import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import type { Board } from "../board/model.ts";
import { allowedScope, autoProject, autoResult, scopeResult, standard } from "../cloud-contract/automatic.ts";
import { endpoint } from "../cloud-contract/environment.ts";
import { reader } from "../git/read.ts";
import { automatic, matchKey } from "./connect.ts";
import { identity, type Credentials } from "./credentials.ts";
import { origin } from "./origin.ts";
import { suspend } from "./queue.ts";
import { bindings, transaction } from "./state.ts";

export function projects(db: DatabaseSync, board: () => Board, file: string, key: Credentials, git = reader()) {
  let secret: Buffer | undefined;
  const seen = new Map<string, { scan: string; at: number }>();
  const signal = new AbortController();
  let next = 0;
  let checked = "";
  const revision = () => board().projects.map(p => p.id + ":" + p.observedAt + ":" + !!p.localOnly + ":" + p.monitoring).join(",");
  let verified = false;
  let refreshAt = 0;
  async function refreshScope() {
    if (Date.now() < refreshAt) return;
    refreshAt = Date.now() + 300000;
    const response = await fetch(endpoint(key.target, "ingest").replace(/v1\/$/, "v2/scope"), {
      method: "POST", redirect: "error", signal: AbortSignal.any([signal.signal, AbortSignal.timeout(8000)]),
      headers: { Authorization: "Bearer " + key.secret, "Content-Type": "application/json" },
      body: JSON.stringify({ deviceId: key.deviceId }),
    });
    if (!response.ok) return;
    const { extra, slots } = scopeResult.parse(await response.json());
    if (signal.signal.aborted || !enabled() || !extra.length) return;
    transaction(db, () => {
      for (const b of bindings(db)) {
        if (!slots.includes(b.slot) || !b.permission || !valid(b.project)) continue;
        const grant = standard(b.slot, extra);
        if (isDeepStrictEqual(b.permission, grant)) continue;
        db.prepare("UPDATE binding SET allow=?,paired=0,fingerprint='' WHERE slot=?").run(JSON.stringify(grant.fields), b.slot);
        db.prepare("UPDATE view_grant SET value=? WHERE slot=?").run(JSON.stringify(grant), b.slot);
        db.prepare("DELETE FROM packet WHERE slot=?").run(b.slot);
      }
    });
  }
  const enabled = () => {
    const state = automatic(db);
    return state.enabled && !state.paused;
  };
  function valid(project: string) {
    return !signal.signal.aborted && enabled() && identity(file) === key.fileId &&
      board().projects.some(p => p.monitoring && !p.localOnly && p.id === project) &&
      !db.prepare("SELECT 1 FROM excluded WHERE project=?").get(project);
  }
  async function scan() {
    if (!enabled()) return;
    if (db.prepare("SELECT 1 FROM binding WHERE warning IN ('元の DB を確認・再登録','登録の失効・復元・二重起動を確認')").get()) return;
    const data = board();
    if (data.scanning || data.failed) return;
    const start = revision();
    secret ??= matchKey(db);
    try { await refreshScope(); } catch { refreshAt = Date.now() + 30000; }
    if (signal.signal.aborted) return;
    const existing = new Map(bindings(db).map(b => [b.project, b]));
    const list = data.projects.filter(p => p.monitoring && p.observedAt && !p.id.startsWith("repo_pending_"))
      .sort((a, b) => Number(existing.has(b.id)) - Number(existing.has(a.id)));
    for (const [index, project] of list.entries()) {
      if (signal.signal.aborted) return;
      const id = project.id;
      if (!valid(id)) continue;
      const b = existing.get(id);
      if (b && b.status !== "active" && b.warning !== "接続先を確認できません") continue;
      // 上限超過分は枠が空くまでローカルで保留し、既存の同期を追加要求で待たせない。
      if (!b && Number(db.prepare("SELECT count(*) AS n FROM binding").get()!.n) >= 16) {
        db.prepare(`INSERT INTO autolink(project,slot,linked,warning) VALUES(?,?,0,'登録上限（16件）')
          ON CONFLICT(project) DO UPDATE SET warning=excluded.warning WHERE autolink.warning NOT IN ('接続先が変わりました',excluded.warning)`)
          .run(id, randomUUID());
        continue;
      }
      const previous = seen.get(id);
      if (previous?.scan === project.observedAt && Date.now() < previous.at + 30000) continue;
      let found;
      try { found = await origin(git, project, secret, index + 1); }
      catch {
        if (valid(id) && b) transaction(db, () => suspend(db, b.slot, "接続先を確認できません"));
        continue;
      }
      if (!valid(id)) continue;
      const link = db.prepare("SELECT * FROM autolink WHERE project=?").get(id);
      const slotId = b?.slot ?? String(link?.slot ?? randomUUID());
      if (link?.stamp && link.stamp !== found.stamp) {
        transaction(db, () => {
          suspend(db, slotId, "接続先が変わりました");
          db.prepare("UPDATE autolink SET warning='接続先が変わりました' WHERE project=?").run(id);
        });
        continue;
      }
      if (b?.warning === "接続先を確認できません") db.prepare("UPDATE binding SET status='active',warning='' WHERE slot=?").run(slotId);
      if (link?.linked && link.stamp) {
        seen.set(id, { scan: project.observedAt!, at: Date.now() });
        continue;
      }
      if (Date.now() < next) continue;
      db.prepare("INSERT OR IGNORE INTO autolink(project,slot,stamp,linked) VALUES(?,?,?,0)").run(id, slotId, found.stamp);
      const input = autoProject.parse({ deviceId: key.deviceId, slotId, match: found.match, name: found.name, existing: !!b });
      try {
        const response = await fetch(endpoint(key.target, "ingest").replace(/v1\/$/, "v2/project"), {
          method: "POST", redirect: "error", signal: AbortSignal.any([signal.signal, AbortSignal.timeout(8000)]),
          headers: { Authorization: "Bearer " + key.secret, "Content-Type": "application/json" }, body: JSON.stringify(input),
        });
        if (!valid(id)) continue;
        if (!response.ok) {
          const warning = response.status === 409 ? "登録上限または照合の競合" :
            [401, 403].includes(response.status) ? "PC の許可を確認してください" : "自動登録の再試行待ち";
          db.prepare("UPDATE autolink SET warning=? WHERE project=?").run(warning, id);
          if (response.status === 429) next = Date.now() + 30000;
          continue;
        }
        const { slot } = autoResult.parse(await response.json());
        if (!valid(id) || (b ? slot !== null : !slot || slot.slotId !== slotId || !isDeepStrictEqual(allowedScope(slot), slot))) continue;
        transaction(db, () => {
          if (slot) {
            db.prepare("INSERT INTO binding(slot,project,allow,status) VALUES(?,?,?,'active')").run(slotId, id, JSON.stringify(slot.fields));
            db.prepare("INSERT INTO view_grant VALUES(?,?)").run(slotId, JSON.stringify(slot));
          }
          db.prepare("UPDATE autolink SET stamp=?,linked=1,warning='' WHERE project=?").run(found.stamp, id);
        });
        seen.set(id, { scan: project.observedAt!, at: Date.now() });
      } catch {
        if (!signal.signal.aborted) {
          next = Date.now() + 15000;
          db.prepare("UPDATE autolink SET warning='自動登録の再試行待ち' WHERE project=?").run(id);
        }
      }
    }
    checked = start;
    verified = true;
  }
  return { scan, ready: () => !enabled() || verified && !board().scanning && checked === revision(), reset() { seen.clear(); verified = false; },
    close() { signal.abort(); secret?.fill(0); } };
}
