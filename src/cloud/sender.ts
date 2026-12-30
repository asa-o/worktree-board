import { projects } from "./automatic.ts";
import { graphWorker } from "./graphs.ts";
import { eventBatch } from "./timeline.ts";
import type { DatabaseSync } from "node:sqlite";
import type { BoardService } from "../board/service.ts";
import { endpoint } from "../cloud-contract/environment.ts";
import { identity, type Credentials } from "./credentials.ts";
import { acknowledge, postpone, prepare, reconcile, reject } from "./queue.ts";
import { bindings, transaction } from "./state.ts";

export function retryDelay(attempt: number, retry: string | null, now: number, random = Math.random) {
  if (retry) {
    const wait = /^\d+$/.test(retry) ? Number(retry) * 1000 : Date.parse(retry) - now;
    if (Number.isFinite(wait) && wait > 0) return wait;
  }
  return Math.min(300000, 5000 * 2 ** Math.min(attempt, 6) * (1 + random() * .25));
}

export function sender(db: DatabaseSync, source: DatabaseSync, service: BoardService, file: string, key: Credentials) {
  let closed = false, sending = false, attempt = 0, after = 0;
  let timer: NodeJS.Timeout | undefined;
  let controller: AbortController | undefined;
  let dueTimer: NodeJS.Timeout | undefined;
  const registration = projects(db, service.confirmed, file, key);
  const diagnose = (message: string) => {
    try { db.prepare("UPDATE sender SET warning=?").run(message); }
    catch { /* 同期 DB の障害は元の DB に書き込まない。 */ }
  };
  function plan(ms = 2000) {
    if (closed || timer) return;
    timer = setTimeout(() => { timer = undefined; void drain(); }, ms);
  }
  function change() {
    try {
      // 監視停止や削除は再送待ちより先に反映する。
      const before = db.prepare("SELECT seq FROM packet").get();
      transaction(db, () => reconcile(db, source, service.confirmed()));
      if (before && !db.prepare("SELECT seq FROM packet").get()) {
        controller?.abort();
        after = 0;
      }
      if (db.prepare("SELECT 1 FROM binding WHERE status='retiring'").get() && !before) after = 0;
      plan();
    } catch { controller?.abort(); diagnose("同期用の保存先を確認してください"); }
  }
  async function drain() {
    if (closed || sending || Date.now() < after) return;
    sending = true;
    let retry: string | null = null;
    try {
      if (identity(file) !== key.fileId) { diagnose("元の DB が変わりました。再登録してください"); return; }
      await registration.scan();
      if (closed) return;
      if (!registration.ready()) { plan(); return; }
      const item = prepare(db, source, service.confirmed(), Date.now());
      const due = db.prepare("SELECT min(due) AS n FROM delayed WHERE done=0").get()?.n;
      clearTimeout(dueTimer);
      if (due) dueTimer = setTimeout(() => plan(0), Math.max(1, Number(due) - Date.now()));
      if (!item) return;
      controller = new AbortController();
      const permission = bindings(db).find(b => b.slot === item.slot)?.permission;
      const headers = { Authorization: "Bearer " + key.secret, "Content-Type": "application/json" };
      const base = endpoint(key.target, "ingest");
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]);
      if (permission && JSON.parse(item.body).kind === "pulse") {
        const check = await fetch(base.replace(/v1\/$/, "v2/pair"), {
          method: "POST", redirect: "error", headers, signal, body: JSON.stringify({ deviceId: key.deviceId, slot: permission }),
        });
        if (closed || controller.signal.aborted) return;
        if ([404, 426].includes(check.status)) { postpone(db, item, Date.now()); plan(100); return; }
        if ([401, 403, 400].includes(check.status)) { reject(db, item, check.status); return; }
        if (!check.ok || (await check.json()).paired !== true) throw new Error();
        if (closed || controller.signal.aborted) return;
      }
      const v2 = JSON.parse(item.body).v === 2;
      const res = await fetch(v2 ? base.replace(/v1\/$/, "v2/sync") : base + "sync", {
        method: "POST", redirect: "error", signal, headers, body: item.body,
      });
      if (closed || controller.signal.aborted) return;
      if (res.ok) {
        const result = await res.json();
        if (closed || controller.signal.aborted) return;
        acknowledge(db, source, item, result, Date.now());
      } else if (v2 && [404, 426].includes(res.status)) postpone(db, item, Date.now());
      else if ([400, 401, 403, 404, 409, 413, 415, 426].includes(res.status)) reject(db, item, res.status);
      else {
        if (res.status === 429) retry = res.headers.get("Retry-After");
        throw new Error();
      }
      attempt = 0;
      after = 0;
      plan(100);
    } catch {
      if (closed) return;
      if (controller?.signal.aborted) { plan(); return; }
      const now = Date.now();
      const delay = retryDelay(attempt++, retry, now);
      after = now + delay;
      diagnose("同期の再試行待ち");
      setTimeout(() => plan(0), Math.min(2147483647, Math.ceil(delay) + 10)).unref();
    } finally { sending = false; controller = undefined; }
  }
  let history: AbortController | undefined;
  let historyAfter = 0;
  const deferred = new Map<string, number>();
  async function sendEvents() {
    if (closed || history || Date.now() < historyAfter) return;
    try {
      if (!registration.ready() || identity(file) !== key.fileId || db.prepare("SELECT 1 FROM binding WHERE status='retiring'").get()) return;
      const now = Date.now();
      for (const [slot, until] of deferred) if (until <= now) deferred.delete(slot);
      const body = eventBatch(db, key.deviceId, [...deferred.keys()]);
      if (!body) return;
      history = new AbortController();
      const response = await fetch(endpoint(key.target, "ingest").replace(/v1\/$/, "v2/events"), {
        method: "POST", redirect: "error", signal: AbortSignal.any([history.signal, AbortSignal.timeout(10000)]),
        headers: { Authorization: "Bearer " + key.secret, "Content-Type": "application/json" }, body: JSON.stringify(body),
      });
      if (!response.ok) {
        const at = Date.now();
        const until = at + retryDelay(2, response.headers.get("Retry-After"), at);
        // 枠固有の拒否はほかの時系列を止めない。過負荷や通信障害は送信全体で待つ。
        if ([400, 403, 409, 413].includes(response.status)) deferred.set(body.slotId, until);
        else historyAfter = until;
        return;
      }
      const result = await response.json();
      if (closed || history.signal.aborted || !Array.isArray(result.accepted)) return;
      transaction(db, () => {
        for (const item of body.items) if (result.accepted.includes(item.id)) {
          db.prepare("DELETE FROM milestones WHERE slot=? AND id=?").run(body.slotId, item.id);
        }
      });
    } catch { historyAfter = Date.now() + 10000; }
    finally { history = undefined; }
  }
  const graphs = graphWorker(db, service, file, key, registration.ready);
  const timeline = setInterval(() => void sendEvents(), 3000);
  const tick = setInterval(change, 30000);
  service.changes.on("change", change);
  change();
  return {
    busy: () => sending || !!history || graphs.busy(),
    ready: () => !closed && identity(file) === key.fileId && registration.ready(),
    changed(cancel: boolean) {
      if (cancel) { registration.reset(); graphs.cancel(); history?.abort(); controller?.abort(); after = 0; }
      change();
    },
    close() {
      closed = true;
      registration.close();
      graphs.close();
      controller?.abort();
      history?.abort();
      clearInterval(timeline);
      clearInterval(tick);
      clearTimeout(timer);
      clearTimeout(dueTimer);
      service.changes.off("change", change);
    },
  };
}
