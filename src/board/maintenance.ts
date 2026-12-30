import { createHash } from "node:crypto";
import { existsSync, lstatSync, readFileSync, readdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { directory, failure, loadCatalog, readFile } from "../activity/files.ts";
import { activityEvent } from "../contracts.ts";
import { destination, envelope } from "../progress/store.ts";
import type { Erasure, Project, Retention } from "./model.ts";
import { RequestError } from "./settings.ts";

export const day = 86_400_000;

export function expire(db: DatabaseSync, root: string | undefined, days: Retention, now: number) {
  if (root) {
    const diagnostics = directory(join(directory(root), "diagnostics"));
    for (const product of ["claude", "codex"]) {
      const file = join(diagnostics, product + ".json");
      if (!existsSync(file)) continue;
      const entry = failure.parse(readFile(file, 1024));
      if (Date.parse(entry.at) < now - days.diagnostics * day) unlinkSync(file);
    }
  }
  // 集約停止中の通知にも受信箱から取り込んだ日を起点に保持期間を与える。
  const cutoff = new Date(now - days.events * day).toISOString();
  return db.prepare("DELETE FROM events WHERE received_at < ?").run(cutoff).changes;
}

const places = "SELECT id FROM worktrees WHERE repo_id=?";
const summaries = "SELECT scan_id,position FROM scan_repositories WHERE repo_id=? OR " +
  "(repo_id IS NULL AND json_extract(summary,'$.path')=?)";

// フック処理が持つファイル名だけを使う。入力や DB のパスを削除先に使わない。
function ownedFiles(db: DatabaseSync, root: string, id: string) {
  if (loadCatalog(root).repos.some(repo => repo.id === id)) throw new RequestError(409, "監視停止を確認できません。");
  const trees = new Set(db.prepare(places).all(id).map(row => row.id));
  const belongs = new Set<string>();
  const shared = new Set<string>();
  for (const row of db.prepare("SELECT session_key,worktree_id FROM bindings UNION SELECT session_key,worktree_id FROM events").iterate()) {
    (trees.has(row.worktree_id) ? belongs : shared).add(String(row.session_key));
  }
  const folder = directory(join(root, "inbox"));
  const pending: string[] = [];
  for (const name of readdirSync(folder)) {
    if (!name.endsWith(".ready")) continue;
    const file = join(folder, name);
    const input = readFile(file, 16384);
    if (name.endsWith(".report.ready")) {
      if (trees.has(destination(envelope.parse(input)))) pending.push(file);
    } else {
      const event = activityEvent.parse(input);
      if (event.pendingRepository === id || trees.has(event.worktreeId)) {
        pending.push(file);
        belongs.add(event.sessionKey);
      } else shared.add(event.sessionKey);
    }
  }
  const cursors: string[] = [];
  const cache = directory(join(root, "cursors"));
  for (const key of belongs) {
    if (shared.has(key) || !/^session_[a-f0-9]{64}$/.test(key)) continue;
    const file = join(cache, key + ".json");
    if (existsSync(file + ".lock")) throw new RequestError(409, "受信中です。少し待ってからもう一度確認してください。");
    const stat = lstatSync(file, { throwIfNoEntry: false });
    if (!stat) continue;
    if (!stat.isFile() || stat.nlink !== 1 || stat.size > 2048) throw new Error();
    cursors.push(file);
  }
  return { pending, cursors };
}

function nameKey(path: string) {
  return createHash("sha256").update(basename(dirname(path)) + "/" + basename(path)).digest("hex");
}

function fingerprint(path: string) {
  const info = lstatSync(path, { bigint: true });
  if (!info.isFile() || info.nlink !== 1n || info.size > 16384n) throw new Error();
  return createHash("sha256").update([info.dev, info.ino, info.birthtimeNs].join(":"))
    .update(readFileSync(path)).digest("hex");
}

// DB の確定前にはファイルに触れない。確定後の中断は次回起動時に同じ対象だけを整理する。
// DB にパスや本文を残さず、ディレクトリを列挙して元のファイルと照合する。
export function finishErasure(db: DatabaseSync, root: string | undefined) {
  if (!root || !db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='erasure_files'").get()) return;
  const files = new Map(db.prepare("SELECT name_key, fingerprint FROM erasure_files").all()
    .map(row => [row.name_key, row.fingerprint]));
  for (const kind of ["inbox", "cursors"]) {
    const folder = directory(join(directory(root), kind));
    for (const name of readdirSync(folder)) {
      if (kind === "inbox" ? !name.endsWith(".ready") : !/^session_[a-f0-9]{64}\.json$/.test(name)) continue;
      const path = join(folder, name);
      const expected = files.get(nameKey(path));
      if (!expected) continue;
      if (kind === "cursors" && existsSync(path + ".lock")) throw new Error("受信中です");
      if (fingerprint(path) === expected) unlinkSync(path);
    }
  }
  db.exec("DROP TABLE erasure_files");
}

export function erasure(db: DatabaseSync, root: string | undefined, project: Project) {
  if (project.monitoring) throw new RequestError(409, "先に監視を停止してください。");
  const { id, path } = project;
  const count = (sql: string, ...args: string[]) =>
    Number(db.prepare("SELECT count(*) n FROM " + sql).get(...args)!.n);
  const files = root ? ownedFiles(db, root, id) : { pending: [], cursors: [] };
  const memos = db.prepare("SELECT id, revision FROM memos WHERE repo_id=? ORDER BY id").all(id);
  const counts = {
    memos: memos.length,
    worktrees: count("worktrees WHERE repo_id=?", id),
    observations: count("observations WHERE (scan_id,position) IN (" + summaries + ")", id, path),
    events: count("events WHERE worktree_id IN (" + places + ")", id),
    tasks: count("tasks WHERE repo_id=?", id),
    reports: count("reports WHERE worktree_id IN (" + places + ")", id),
    pending: files.pending.length, cursors: files.cursors.length,
  };
  const targets = [...files.pending, ...files.cursors].map(file => [nameKey(file), fingerprint(file)] as const);
  const confirmation = createHash("sha256").update(JSON.stringify([project, counts, targets, memos])).digest("hex");
  const preview: Erasure = { ...counts, confirmation };
  return {
    preview,
    erase(expected: string) {
      if (confirmation !== expected) throw new RequestError(409, "削除対象が変わりました。件数を確認し直してください。");
      db.exec("PRAGMA secure_delete=ON; BEGIN IMMEDIATE");
      try {
        for (const table of ["reports", "task_worktrees", "bindings", "events"]) {
          db.prepare("DELETE FROM " + table + " WHERE worktree_id IN (" + places + ")").run(id);
        }
        db.prepare("DELETE FROM observations WHERE (scan_id,position) IN (" + summaries + ")").run(id, path);
        db.prepare("DELETE FROM scan_repositories WHERE (scan_id,position) IN (" + summaries + ")").run(id, path);
        db.exec("DELETE FROM scans WHERE NOT EXISTS (SELECT 1 FROM scan_repositories r WHERE r.scan_id=scans.scan_id)");
        for (const table of ["memos", "tasks", "worktrees", "commit_mappings"]) {
          db.prepare("DELETE FROM " + table + " WHERE repo_id=?").run(id);
        }
        db.prepare("DELETE FROM repositories WHERE id=?").run(id);
        if (targets.length) {
          db.exec("CREATE TABLE erasure_files(name_key TEXT PRIMARY KEY, fingerprint TEXT NOT NULL) STRICT");
          const mark = db.prepare("INSERT INTO erasure_files VALUES(?,?)");
          for (const target of targets) mark.run(...target);
        }
        db.exec("COMMIT");
      } catch (error) {
        if (db.isTransaction) db.exec("ROLLBACK");
        throw error;
      }
    },
  };
}
