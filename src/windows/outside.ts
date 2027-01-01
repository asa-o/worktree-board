import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { directory, publish, readFile } from "../activity/files.ts";
import { permissionDelay } from "../activity/permission.ts";
import type { OutsideReceiver } from "../activity/receive.ts";
import { activityStates, currentActivity } from "../activity/store.ts";
import type { Session } from "../board/model.ts";
import { activityEvent, source } from "../contracts.ts";
import { canonical } from "../git/inspect.ts";
import { read, reader } from "../git/read.ts";
import { localPath } from "../git/storage.ts";

const notice = z.strictObject({
  cwd: z.string().max(4096).refine(localPath), at: activityEvent.shape.observedAt, source,
  session: z.string().regex(/^session_[a-f0-9]{64}$/), parent: z.string().regex(/^session_[a-f0-9]{64}$/).nullable(),
  kind: activityEvent.shape.kind, ordinal: z.int().positive(), blocking: z.boolean().optional(),
});
type Notice = z.infer<typeof notice>;
export interface OutsideSession extends Session {
  id: string;
  cwd: string;
  root: string | null;
  kind: Notice["kind"];
}

// 登録前は受け渡し用の一時ファイルだけを使い、履歴・控え・共有用の DB には入れない。
export const saveOutside: OutsideReceiver = (root, cwd, e, blocking) => {
  const folder = directory(join(root, "outside"));
  publish(join(folder, randomUUID() + ".ready"), notice.parse({
    cwd, at: e.observedAt, source: e.source, session: e.sessionKey, parent: e.parentKey ?? null,
    kind: e.kind, ordinal: e.ordinal, blocking,
  }));
};

const git = reader(1500);
async function repository(cwd: string) {
  try {
    const dirs = (await read(git, cwd, "rev-parse", "--path-format=absolute", "--git-common-dir",
      "--is-bare-repository", "--is-inside-work-tree")).trimEnd().split("\n");
    if (dirs.length !== 3 || !localPath(dirs[0]!)) return null;
    const common = canonical(dirs[0]!);
    const root = dirs[1] === "true" ? common : dirs[2] === "true" ?
      canonical((await read(git, cwd, "rev-parse", "--show-toplevel")).trimEnd()) : null;
    return { common, root };
  } catch { return null; }
}

type Entry = Notice & { id: string; since: string };
const lifetime = 24 * 60 * 60 * 1000;

export function outsideMonitor(root: string, changed: () => void) {
  const folder = join(root, "outside");
  const sessions = new Map<string, Entry>();
  const paths = new Map<string, { checked: number; repo: Awaited<ReturnType<typeof repository>> }>();
  let rows: OutsideSession[] = [];
  let busy = false;
  let failed = false;

  function accept(n: Notice) {
    const prev = sessions.get(n.session);
    if (prev && prev.ordinal >= n.ordinal) return;
    if (prev?.cwd === n.cwd && n.kind === "session.started" &&
        ["running", "permission"].includes(activityStates[prev.kind])) return;
    if (n.kind === "session.ended" && prev?.kind === "turn.action") return;
    const repeated = prev?.kind === "permission.requested" && n.kind === prev.kind;
    sessions.set(n.session, { ...n, id: prev?.id ?? randomUUID(), since: repeated ? prev.since : n.at });
  }

  function collect(now: number) {
    const batch: Notice[] = [];
    mkdirSync(join(directory(root), "outside"), { recursive: true, mode: 0o700 });
    let count = 0;
    for (const name of readdirSync(directory(folder))) {
      if (!/^[a-f0-9-]{36}\.ready$/.test(name)) continue;
      if (++count > 256) break;
      const file = join(folder, name);
      try {
        const n = notice.parse(readFile(file, 32768));
        if (Date.parse(n.at) <= now + 60_000 && now - Date.parse(n.at) < lifetime) batch.push(n);
      } catch (e) {
        if ((e as NodeJS.ErrnoException).code) continue;
      }
      try { unlinkSync(file); } catch { /* 同じ連番は次の巡回で無視する。 */ }
    }
    batch.sort((a, b) => a.ordinal - b.ordinal).forEach(accept);
  }

  // 登録済みの別ワークツリーも共通管理先で除外する。フォルダの前方一致では入れ子を判定できない。
  async function tick(registered: () => Set<string>, newer: (entry: Entry) => boolean, now = Date.now()) {
    if (busy) return;
    busy = true;
    try {
      collect(now);
      const current = [...sessions.values()].sort((a, b) => b.at.localeCompare(a.at));
      const active = new Map<string, number>();
      for (const [i, n] of current.entries()) {
        if (i >= 100 || now - Date.parse(n.at) >= lifetime || newer(n)) sessions.delete(n.session);
        else if (!active.has(n.cwd)) active.set(n.cwd, Date.parse(n.at));
      }
      for (const cwd of paths.keys()) if (!active.has(cwd)) paths.delete(cwd);
      // 新しい通知がなければ Git を繰り返し起動しない。
      const check = [...active].filter(([cwd, latest]) => {
        const prior = paths.get(cwd);
        return !prior || (latest > prior.checked && now - prior.checked >= 30_000);
      });
      await Promise.all(check.slice(0, 4).map(async ([cwd]) => {
        paths.set(cwd, { checked: now, repo: await repository(cwd) });
      }));
      const known = sessions.size ? registered() : new Set<string>();
      const next: OutsideSession[] = [];
      for (const n of current) {
        if (!sessions.has(n.session)) continue;
        const repo = paths.get(n.cwd)?.repo;
        if (repo && (known.has(repo.common) || (repo.root && known.has(repo.root)))) {
          sessions.delete(n.session);
          continue;
        }
        const state = n.kind === "permission.requested" && now - Date.parse(n.since) < permissionDelay ?
          "running" : activityStates[n.kind];
        const question = n.blocking === undefined || (state !== "running" && state !== "permission") ?
          null : n.blocking ? "question.waiting" : "question.asked";
        next.push({ id: n.id, cwd: n.cwd, root: repo?.root ?? null, source: n.source,
          at: n.at, kind: n.kind, key: n.session.slice(8, 16), parent: n.parent?.slice(8, 16) ?? null,
          missingReport: false, ...currentActivity(state, n.at, now, question) });
      }
      if (failed || JSON.stringify(rows) !== JSON.stringify(next)) {
        failed = false;
        rows = next;
        changed();
      }
    } catch {
      if (!failed) {
        failed = true;
        changed();
      }
    } finally { busy = false; }
  }
  return { tick, list: () => rows, get failed() { return failed; },
    session: (id: string) => [...sessions.values()].find(n => n.id === id && !n.parent) };
}
