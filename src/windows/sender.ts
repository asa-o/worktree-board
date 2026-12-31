import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import type { BoardService } from "../board/service.ts";
import { origin } from "../cloud/origin.ts";
import { pageRequest } from "../cloud-contract/reader.ts";
import { ack, received, registration, type Proof } from "../cloud-contract/windows-registration.ts";
import type { Access } from "../cloud-contract/windows.ts";
import type { Git } from "../git/read.ts";
import { RemoteFailure, type Api } from "./connection.ts";
import { historySource } from "./history.ts";
import { deliver, key, localProjection, pause, prepare, select, type Selection } from "./sharing.ts";

type Service = Pick<BoardService, "confirmed" | "historyVersions" | "commits" | "worktreeCommits">;
type Answer = NonNullable<Awaited<ReturnType<typeof historySource>>>;
export type Report = { project: string; state: string; at: number; omitted: number };
export type SenderConfig = { proof: Proof; selection: Selection; matchKey: string; revision: number };

export function sender(db: DatabaseSync, source: DatabaseSync, service: Service, git: Git, api: Api,
  config: SenderConfig, notify: () => void, clock = Date.now) {
  const { proof, selection, matchKey, revision } = config;
  const slots = selection.slots.map(entry => ({
    entry, stamp: null as string | null, due: 0, check: 0, last: 0, sent: -1, revision: 0, retry: 0,
    answer: undefined as Answer | undefined, report: { project: entry.project, at: 0, omitted: 0, state: "接続待ち" },
  }));
  let active = true, working = false, verified = false, ready = false, errors = 0, retry = 0;
  let pulse = 0, nextClaim = 0, due = 0;
  let status = "接続待ち";
  const set = (value: string) => { if (value !== status) { status = value; notify(); } };
  function change(ids?: string[]) {
    if (!active || ids?.length === 0) return;
    // 対象行を特定できるときは無関係なプロジェクトの一覧・履歴の版を更新しない。
    const changed = ids && new Set(ids);
    const rows = changed && service.confirmed().rows.filter(r => changed.has(r.id));
    const projects = rows && rows.length === changed?.size ? new Set<string>(rows.map(r => r.projectId)) : undefined;
    for (const s of slots) if (!projects || projects.has(s.entry.project)) s.revision++;
    if (!due) due = clock() + 2000;
  }
  function current(s: typeof slots[number]) {
    if (!active || !verified) return "停止";
    return select(service.confirmed(), selection, s.entry.project, s.stamp);
  }
  async function check(s: typeof slots[number]) {
    const p = service.confirmed().projects.find(p => p.id === s.entry.project);
    s.stamp = null;
    if (p?.monitoring && !p.localOnly) {
      try { s.stamp = (await origin(git, p, Buffer.from(matchKey, "base64url"), 1)).stamp; }
      catch { /* 接続先を確認できない間はこの枠だけ保留する。 */ }
    }
    s.check = clock() + 30000;
    return current(s);
  }
  async function send(s: typeof slots[number], now: number) {
    const { grant, project } = s.entry;
    const updated = s.revision;
    const changed = s.sent !== updated && now >= due && now - s.last >= 10000;
    if (!s.retry && s.check > now && !changed && now < s.due || s.retry > now) return;
    const result = await check(s);
    if (!active) return;
    if (typeof result === "string") {
      pause(db, grant);
      s.answer = undefined;
      s.retry = 0;
      s.sent = updated;
      s.last = now;
      s.due = now + 30000;
      s.report.state = result;
      return;
    }
    if (!s.retry && !changed && now < s.due) return;
    const board = service.confirmed();
    if (board.scanning) { s.retry = now + 2000; return; }
    const job = prepare(db, board, project, grant, now, source);
    if (typeof job === "object") {
      s.report.omitted = job.omitted;
      s.sent = updated;
      s.last = now;
      s.answer = await historySource(db, service, grant, () => current(s), clock).catch(() => undefined);
    } else if (job !== "受領待ち") {
      s.report.state = job;
      s.retry = now + 10000;
      return;
    }
    if (!active) return;
    let denied = false;
    const state = await deliver(db, {
      async submit(body) {
        try {
          return received.parse(await api({ op: "submit", proof, slot: grant.slot, bytes: Buffer.from(body).toString("base64") }));
        } catch (e) {
          if (e instanceof RemoteFailure && [401, 403, 409].includes(e.status)) denied = true;
          throw e;
        }
      },
    }, grant, () => current(s), now);
    if (!active) return;
    if (denied) throw new RemoteFailure(403);
    s.report.state = state;
    if (state === "確定" || state === "一部取得失敗") {
      if (state === "確定") s.report.at = clock();
      s.retry = 0;
      const more = db.prepare("SELECT 1 FROM signal WHERE slot=? LIMIT 1").get(key(grant));
      const delayed = db.prepare("SELECT min(due) AS due FROM delayed WHERE slot=? AND done=0").get(key(grant));
      s.due = Math.min(now + (more ? 10000 : state === "確定" ? 300000 : 30000), Number(delayed?.due ?? Infinity));
      if (typeof job === "string") s.sent = -1;
    } else {
      s.retry = Math.max(now + 5000, Number(db.prepare("SELECT retry FROM stream WHERE id=?").get(key(grant))?.retry ?? 0));
    }
  }
  async function answer() {
    const ticket = pageRequest.nullable().parse(await api({ op: "claim", proof }));
    if (!active || !ticket) return;
    const slot = slots.find(s => s.entry.grant.slot === ticket.query.slot);
    if (!slot?.answer || typeof await check(slot) === "string") return;
    const result = await slot.answer(ticket);
    if (result && active && typeof current(slot) !== "string") await api({ op: "answer", proof, ticket, result });
  }
  async function tick() {
    const now = clock();
    if (!active || working || now < retry) return;
    working = true;
    try {
      if (!verified) {
        const result = registration.parse(await api({ op: "session", proof }));
        if (!active) return;
        if (result.pc !== proof.pc || result.generation !== proof.generation || result.revision !== revision ||
            !isDeepStrictEqual(result.grants, selection.slots.map(s => s.grant))) throw new RemoteFailure(403);
        verified = true;
      }
      if (now >= pulse) {
        ack.parse(await api({ op: "pulse", proof }));
        pulse = now + 60000;
      }
      if (!active) return;
      if (now >= due) due = 0;
      for (const slot of slots) {
        if (!active) return;
        await send(slot, clock());
      }
      if (!active) return;
      if (now >= nextClaim && slots.some(s => s.answer)) {
        nextClaim = now + 10000;
        await answer().catch(() => {});
      }
      errors = 0;
      ready = true;
      set(slots.some(s => s.report.state !== "確定") ? "共有中・要確認" : "共有中");
    } catch (e) {
      if (!active) return;
      if (e instanceof RemoteFailure && [401, 403].includes(e.status)) {
        verified = false;
        active = false;
        set("登録・許可の確認");
      } else {
        retry = now + Math.min(300000, 5000 * 2 ** errors++);
        set("通信再試行待ち");
      }
    } finally { working = false; }
  }
  return {
    tick, change,
    reports: () => slots.map(s => s.report),
    status: () => status,
    local(grant: Access) {
      const item = slots.find(s => s.entry.grant.slot === grant.slot);
      if (!active || !ready || !verified || !item || item.check < clock() || item.report.state !== "確定") return;
      return localProjection(db, service.confirmed(), selection, grant, item.stamp);
    },
    stop(discard: boolean) {
      active = false;
      if (discard) for (const s of slots) pause(db, s.entry.grant);
    },
  };
}
