import { lstat, readdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { digest } from "../activity/files.ts";
import type { Detail } from "../board/model.ts";
import { source } from "../contracts.ts";
import { localPath } from "../git/storage.ts";
import type { ChatTarget } from "./protocol.ts";

// 行の短縮表示は候補の指定にだけ使い、衝突時には開かない。作業は報告の版で固定する。
function binding(db: DatabaseSync, { row, reports }: Detail, target: ChatTarget) {
  if ("key" in target) {
    if (row.archived === "task" || !row.sessions.some(s =>
      s.source === target.source && s.key === target.key && !s.parent)) return;
    const matches = db.prepare(`SELECT DISTINCT source, session_key FROM bindings
      WHERE worktree_id=? AND source=? AND substr(session_key,9,8)=? AND parent_key IS NULL LIMIT 2`)
      .all(row.id, target.source, target.key);
    return matches.length === 1 ? matches[0] : undefined;
  }
  if ("requestId" in target) {
    if (!reports.some(r => r.requestId === target.requestId)) return;
    return db.prepare("SELECT source,session_key FROM reports WHERE request_id=?").get(target.requestId);
  }
  const task = row.progress?.task;
  if (task?.taskId !== target.taskId || task.revision !== target.revision) return;
  return db.prepare("SELECT source,session_key FROM reports WHERE task_id=? AND revision=?")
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
const metadata = z.object({ cliSessionId: uuid, sessionId: z.string(), isArchived: z.boolean().optional() });

async function claudeSession(path: string) {
  try {
    const stat = await lstat(path);
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2 * 1024 * 1024) return;
    const value = metadata.parse(JSON.parse(await readFile(path, "utf8")));
    if (value.isArchived || value.sessionId !== basename(path, ".json")) return;
    return { cli: value.cliSessionId, desktop: uuid.parse(value.sessionId.slice(6)) };
  } catch { return; }
}

export async function resolveChat(db: DatabaseSync, detail: Detail, target: ChatTarget) {
  const record = binding(db, detail, target);
  if (!record?.session_key || record.source === "user") return null;
  return resolveSession(db, source.parse(record.source), String(record.session_key));
}

export async function resolveSession(db: DatabaseSync, product: z.infer<typeof source>, session: string) {
  const salt = String(db.prepare("SELECT salt FROM hook_namespace").get()!.salt);
  const matches = (id: string) => "session_" + digest(salt, product, id) === session;
  if (product === "codex") {
    const root = join(process.env.CODEX_HOME || join(homedir(), ".codex"), "sessions");
    const paths = await files(root, [/^\d{4}$/, /^\d\d$/, /^\d\d$/], /^rollout-.*-[a-f0-9-]{36}\.jsonl$/);
    for (const path of paths) {
      const id = basename(path, ".jsonl").slice(-36);
      if (uuid.safeParse(id).success && matches(id)) return { source: product, id };
    }
    return null;
  }
  if (!process.env.APPDATA) return null;
  const root = join(process.env.APPDATA, "Claude", "claude-code-sessions");
  const paths = await files(root, [/./, /./], /^local_[a-f0-9-]{36}\.json$/);
  const found = new Set<string>();
  for (let i = 0; i < paths.length; i += 12) {
    for (const session of await Promise.all(paths.slice(i, i + 12).map(claudeSession))) {
      if (session && matches(session.cli)) found.add(session.desktop);
    }
    if (found.size > 1) return null;
  }
  return found.size === 1 ? { source: product, id: [...found][0]! } : null;
}
