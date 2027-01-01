import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join, win32 } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { digest } from "../activity/files.ts";
import type { Detail } from "../board/model.ts";
import { safeSubject, source } from "../contracts.ts";
import { localPath } from "../git/storage.ts";
import type { ChatChoices, ChatTarget } from "./protocol.ts";

// 行の短縮表示は候補の指定にだけ使い、衝突時には開かない。作業は報告の版で固定する。
function binding(db: DatabaseSync, { row, reports }: Detail, target: ChatTarget) {
  if ("key" in target) {
    if (row.archived === "task" || !row.sessions.some(s =>
      s.source === target.source && s.key === target.key && !s.parent)) return;
    const matches = db.prepare(`SELECT source, session_key, worktree_id,
      (max(ordinal)=1 AND count(*)=1 AND max(state)='ended') AS endedOnly
      FROM bindings WHERE worktree_id=? AND source=? AND substr(session_key,9,8)=? AND parent_key IS NULL
      GROUP BY source, session_key, worktree_id LIMIT 2`)
      .all(row.id, target.source, target.key);
    return matches.length === 1 ? matches[0] : undefined;
  }
  if ("requestId" in target) {
    if (!reports.some(r => r.requestId === target.requestId)) return;
    return db.prepare("SELECT source,session_key,worktree_id FROM reports WHERE request_id=?").get(target.requestId);
  }
  const task = row.progress?.task;
  if (task?.taskId !== target.taskId || task.revision !== target.revision) return;
  return db.prepare("SELECT source,session_key,worktree_id FROM reports WHERE task_id=? AND revision=?")
    .get(task.taskId, task.revision);
}

// 固定階層内の通常ファイルだけを対象にする。会話の本文やディレクトリ名で推測しない。
async function files(root: string, levels: RegExp[], pattern: RegExp) {
  if (!localPath(root) || !(await lstat(root).catch(() => null))?.isDirectory()) return [];
  let dirs = [root];
  for (const level of levels) {
    const next: string[] = [];
    for (const dir of dirs) {
      for (const entry of await readdir(dir, { withFileTypes: true })) {
        if (entry.isDirectory() && level.test(entry.name)) next.push(join(dir, entry.name));
      }
    }
    dirs = next;
  }
  const paths: string[] = [];
  for (const dir of dirs) {
    for (const entry of await readdir(dir, { withFileTypes: true })) {
      if (entry.isFile() && pattern.test(entry.name)) paths.push(join(dir, entry.name));
    }
  }
  return paths;
}

const uuid = z.uuid();
const metadata = z.object({
  cliSessionId: z.string().catch(""), sessionId: z.string(), isArchived: z.boolean().optional(),
  priorCliSessionIds: z.array(z.string()).catch([]), cwd: z.string().catch(""),
  worktreePath: z.string().catch(""), title: z.string().catch(""), lastActivityAt: z.number().catch(0),
});
const active = z.object({ pid: z.int().positive(), sessionId: z.string().min(1).max(512),
  hostSessionId: z.string().regex(/^local_[a-f0-9-]{36}$/i),
  cwd: z.string().catch(""), name: z.string().catch(""), statusUpdatedAt: z.number().catch(0) });

async function managementFile(path: string) {
  const stat = await lstat(path);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) return;
  return JSON.parse(await readFile(path, "utf8")) as unknown;
}

// Code が実行中のプロセスごとに記録した CLI と Desktop の対応。履歴の書き込み前でも引ける。
async function runningSession(path: string) {
  try {
    const v = active.parse(await managementFile(path));
    if (basename(path) !== v.pid + ".json") return;
    const desktop = uuid.parse(v.hostSessionId.slice(6));
    process.kill(v.pid, 0); // 生存確認のみ。終了したプロセスの残存ファイルは使わない。
    return { desktop, cliSessionId: v.sessionId, sessionId: v.hostSessionId,
      cwd: v.cwd, title: v.name, lastActivityAt: v.statusUpdatedAt };
  } catch { return; }
}

async function desktopFiles() {
  const roots: string[] = [];
  if (process.env.APPDATA) roots.push(join(process.env.APPDATA, "Claude"));
  const local = process.env.LOCALAPPDATA;
  if (local && localPath(local)) {
    const packages = join(local, "Packages");
    for (const entry of await readdir(packages, { withFileTypes: true }).catch(() => [])) {
      if (entry.isDirectory() && /^Claude_[a-z0-9]+$/i.test(entry.name)) {
        roots.push(join(packages, entry.name, "LocalCache", "Roaming", "Claude"));
      }
    }
  }
  const results = await Promise.all(roots.map(root => files(join(root, "claude-code-sessions"),
    [/./, /./], /^local_[a-f0-9-]{36}\.json$/i).catch(() => [])));
  return results.flat();
}

async function claudeSession(path: string) {
  try {
    const value = metadata.parse(await managementFile(path));
    if (value.sessionId !== basename(path, ".json")) return;
    return { ...value, desktop: uuid.parse(value.sessionId.slice(6)) };
  } catch { return; }
}

export async function resolveChat(db: DatabaseSync, detail: Detail, target: ChatTarget, choice?: string) {
  const record = binding(db, detail, target);
  if (!record?.session_key || record.source === "user") return null;
  // 引き継ぎ前の報告は、その版を記録した作業場所に限定する。
  const path = db.prepare("SELECT path FROM worktrees WHERE id=?").get(record.worktree_id!)?.path;
  return resolveSession(db, source.parse(record.source), String(record.session_key),
    typeof path === "string" ? path : "", !!record.endedOnly, choice);
}

function folder(path: string) {
  return localPath(path) ? win32.resolve(path).toLowerCase() : "";
}

export async function resolveSession(db: DatabaseSync, product: z.infer<typeof source>, session: string,
  cwd: string, endedOnly: boolean, choice?: string) {
  const salt = String(db.prepare("SELECT salt FROM hook_namespace").get()!.salt);
  const matches = (id: string) => "session_" + digest(salt, product, id) === session;
  if (product === "codex") {
    if (choice) return null;
    const root = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
    const paths = await files(root, [/^\d{4}$/, /^\d\d$/, /^\d\d$/], /^rollout-.*-[a-f0-9-]{36}\.jsonl$/);
    for (const path of paths) {
      const id = basename(path, ".jsonl").slice(-36);
      if (uuid.safeParse(id).success && matches(id)) return { source: product, id };
    }
    return null;
  }
  const root = join(process.env.CLAUDE_CONFIG_DIR || join(homedir(), ".claude"), "sessions");
  const pids = await files(root, [], /^\d+\.json$/).catch(() => []);
  type Claude = { desktop: string; title: string; lastActivityAt: number };
  const found = new Map<string, Claude>();
  const nearby = new Map<string, Claude>();
  const place = folder(cwd);
  let liveCount = 0, historyCount = 0;
  for (const path of pids) {
    const item = await runningSession(path);
    if (!item) continue;
    liveCount++;
    if (matches(item.cliSessionId) || matches(item.sessionId)) found.set(item.desktop, item);
    if (place && folder(item.cwd) === place) nearby.set(item.desktop, item);
  }
  if (!choice && found.size === 1) return { source: product, id: found.keys().next().value! };
  const paths = await desktopFiles();
  let archived = false;
  for (let i = 0; i < paths.length; i += 12) {
    for (const item of await Promise.all(paths.slice(i, i + 12).map(claudeSession))) {
      if (!item) continue;
      historyCount++;
      const exact = (item.cliSessionId !== "" && matches(item.cliSessionId)) || matches(item.sessionId) ||
        item.priorCliSessionIds.some(id => uuid.safeParse(id).success && matches(id));
      if (item.isArchived) { archived ||= exact; continue; }
      if (exact) found.set(item.desktop, item);
      // originCwd は派生ワークツリー間で共通になる。親フォルダや時刻で自動決定しない。
      if (place && folder(item.worktreePath || item.cwd) === place) nearby.set(item.desktop, item);
    }
  }
  if (!choice && found.size === 1) return { source: product, id: found.keys().next().value! };
  const reason = found.size ? "multiple" : archived ? "archived" : endedOnly ? "ended" : "missing";
  const options = [...(found.size ? found : nearby).values()]
    .sort((a, b) => b.lastActivityAt - a.lastActivityAt).slice(0, 100);
  // 選び直した時点でも同じセッション・場所に属する候補だけを許す。順番は識別に使わない。
  const choices: ChatChoices["choices"] = [];
  for (const item of options) {
    const token = digest(salt, "claude-choice", session, place, item.desktop);
    if (choice === token) return { source: product, id: item.desktop };
    const time = item.lastActivityAt;
    choices.push({ token, title: safeSubject(item.title)?.trim().slice(0, 120) || "無題のチャット",
      at: time > 0 && time <= 8640000000000000 ? new Date(time).toISOString() : null });
  }
  return choice ? null : { reason, choices, liveCount, historyCount } satisfies ChatChoices;
}
