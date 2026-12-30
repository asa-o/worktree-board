import { randomUUID } from "node:crypto";
import { statSync } from "node:fs";
import { DatabaseSync } from "node:sqlite";
import { activitySchema, turnTargetSchema } from "../activity/schema.ts";
import { archiveSchema, progressSchema } from "../progress/schema.ts";
import { databasePath, StorageError } from "./storage.ts";
import type { RepositoryId, WorktreeId } from "../contracts.ts";
import type { Discovery, Inspection, Observation, RepositoryResult, Scan } from "./model.ts";

const application = 0x57544244;
export const boardVersion = 7;
const schema = `
CREATE TABLE repositories (
  id TEXT PRIMARY KEY, common_dir TEXT NOT NULL UNIQUE, path TEXT NOT NULL,
  name TEXT NOT NULL, main_path TEXT, target TEXT
) STRICT;
CREATE TABLE worktrees (
  id TEXT PRIMARY KEY, repo_id TEXT NOT NULL REFERENCES repositories(id),
  admin_dir TEXT NOT NULL, identity TEXT NOT NULL, path TEXT NOT NULL, generation INTEGER NOT NULL,
  first_seen TEXT NOT NULL, last_seen TEXT NOT NULL, missing_since TEXT, ended_at TEXT,
  UNIQUE(repo_id, admin_dir, generation)
) STRICT;
CREATE UNIQUE INDEX active_admin ON worktrees(repo_id, admin_dir)
  WHERE ended_at IS NULL AND missing_since IS NULL;
CREATE TABLE commit_mappings (
  repo_id TEXT NOT NULL REFERENCES repositories(id), old TEXT NOT NULL, mapped TEXT NOT NULL,
  source TEXT NOT NULL, confirmed_at TEXT NOT NULL, PRIMARY KEY(repo_id, old)
) STRICT;
CREATE TABLE scans (
  seq INTEGER PRIMARY KEY, scan_id TEXT NOT NULL UNIQUE, observed_at TEXT NOT NULL,
  config_key TEXT NOT NULL, partial INTEGER NOT NULL
) STRICT;
CREATE TABLE scan_repositories (
  scan_id TEXT NOT NULL REFERENCES scans(scan_id), position INTEGER NOT NULL,
  repo_id TEXT REFERENCES repositories(id), summary TEXT NOT NULL CHECK(json_valid(summary)),
  PRIMARY KEY(scan_id, position)
) STRICT;
CREATE TABLE observations (
  id INTEGER PRIMARY KEY, scan_id TEXT NOT NULL, position INTEGER NOT NULL,
  worktree_id TEXT REFERENCES worktrees(id), payload TEXT NOT NULL CHECK(json_valid(payload)),
  FOREIGN KEY(scan_id, position) REFERENCES scan_repositories(scan_id, position),
  UNIQUE(scan_id, worktree_id)
) STRICT;
CREATE INDEX by_worktree ON observations(worktree_id, id);
`;

const memoSchema = `
CREATE TABLE memos (
  id TEXT PRIMARY KEY, repo_id TEXT REFERENCES repositories(id),
  body TEXT NOT NULL, pinned INTEGER NOT NULL DEFAULT 0,
  updated_at TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1
) STRICT;
CREATE INDEX by_memo_scope ON memos(repo_id, pinned DESC, updated_at DESC);
`;

// 表示先だけを変える。初回から管理先を確認できない登録は観測を直接保管する。
const placeArchiveSchema = `
CREATE TABLE place_archives (
  worktree_id TEXT UNIQUE REFERENCES worktrees(id) ON DELETE CASCADE,
  observation_id INTEGER UNIQUE REFERENCES observations(id) ON DELETE CASCADE,
  archived_at TEXT NOT NULL,
  CHECK ((worktree_id IS NULL) <> (observation_id IS NULL))
) STRICT;
CREATE TRIGGER restore_place AFTER UPDATE OF last_seen ON worktrees BEGIN
  DELETE FROM place_archives WHERE worktree_id=NEW.id;
END;
`;

export { StorageError };

// ポートが違っても同じ保存先の集約は一つ。専用の空ファイルをロックし、異常終了時は OS に解放を任せる。
export class WriterBusy extends StorageError {}

export function lockWriter(path: string) {
  if (path === ":memory:") return;
  const lock = new DatabaseSync(databasePath(path + ".writer", [], false), { timeout: 0 });
  try {
    lock.exec("BEGIN EXCLUSIVE");
    return lock;
  } catch {
    lock.close();
    throw new WriterBusy("同じ保存先を使用中です。起動済みのボードの URL を確認してください。");
  }
}

export function openBoard(path: string, readOnly = false) {
  const db = new DatabaseSync(path, { readOnly, timeout: 3000, enableForeignKeyConstraints: true });
  try {
    const version = db.prepare("PRAGMA user_version").get()!.user_version;
    const app = db.prepare("PRAGMA application_id").get()!.application_id;
    if (version === 0 && app === 0 && !readOnly && !db.prepare("SELECT 1 FROM sqlite_schema LIMIT 1").get()) {
      // 版0は空のDBに限定。既存データを伴う移行はこの分岐で行わない。
      db.exec("BEGIN IMMEDIATE");
      db.exec(schema);
      db.exec(activitySchema);
      db.exec(progressSchema);
      db.exec(memoSchema);
      db.exec(archiveSchema);
      db.exec(turnTargetSchema);
      db.exec(placeArchiveSchema);
      db.exec("PRAGMA application_id=" + application + "; PRAGMA user_version=" + boardVersion + "; COMMIT");
    } else if (app !== application || typeof version !== "number" || version < 1 || version > boardVersion) {
      throw new StorageError("未対応のデータベースです");
    } else if (version < boardVersion && !readOnly) {
      // WAL を含む整合した控えができてから移行する。読み取り専用の履歴表示では移行しない。
      db.prepare("VACUUM INTO ?").run(path + ".v" + version + "-" + randomUUID() + ".sqlite");
      db.exec("BEGIN IMMEDIATE");
      if (version === 1) db.exec(activitySchema);
      if (version < 3) db.exec(progressSchema);
      if (version < 4) db.exec(memoSchema);
      // 統合前に場所の保管だけを追加した版5では、作業の保管用の列が未追加。
      const placeOnly = version === 5 && db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='place_archives'").get();
      if (version < 5 || placeOnly) db.exec(archiveSchema);
      if (version < 6) db.exec(turnTargetSchema);
      if (!placeOnly) db.exec(placeArchiveSchema);
      db.exec("PRAGMA user_version=" + boardVersion + "; COMMIT");
    }
    if (!readOnly) db.exec("PRAGMA journal_mode=WAL");
    return db;
  } catch (error) {
    db.close();
    throw error;
  }
}

export function readScan(db: DatabaseSync, scanId: string, configKey?: string): Scan | undefined {
  const scan = db.prepare("SELECT * FROM scans WHERE scan_id=?").get(scanId);
  if (!scan) return;
  if (configKey && scan.config_key !== configKey) throw new StorageError("走査IDは別の設定で使用済みです");
  const repositories: RepositoryResult[] = [];
  const items = db.prepare("SELECT payload FROM observations WHERE scan_id=? AND position=? ORDER BY id");
  for (const row of db.prepare("SELECT * FROM scan_repositories WHERE scan_id=? ORDER BY position").all(scanId)) {
    const worktrees = items.all(scanId, row.position!).map(record => JSON.parse(String(record.payload)));
    repositories.push({ ...JSON.parse(String(row.summary)), worktrees });
  }
  return { scanId, observedAt: String(scan.observed_at), partial: Boolean(scan.partial), repositories };
}

export function history(db: DatabaseSync, worktree?: WorktreeId): Scan[] {
  const ids = worktree
    ? db.prepare("SELECT scan_id FROM observations WHERE worktree_id=? ORDER BY id DESC").all(worktree)
    : db.prepare("SELECT scan_id FROM scans ORDER BY seq DESC").all();
  return ids.map(row => {
    const scan = readScan(db, String(row.scan_id))!;
    if (worktree) {
      for (const repo of scan.repositories) repo.worktrees = repo.worktrees.filter(item => item.worktreeId === worktree);
      scan.repositories = scan.repositories.filter(repo => repo.worktrees.length);
    }
    return scan;
  });
}

export function lookupWorktree(db: DatabaseSync, common: string, admin: string, identity: string) {
  const row = db.prepare(
    "SELECT w.id FROM worktrees w JOIN repositories r ON r.id=w.repo_id " +
    "WHERE r.common_dir=? AND w.admin_dir=? AND w.identity=? AND w.ended_at IS NULL"
  ).get(common, admin, identity);
  return row?.id as WorktreeId | undefined;
}

function register(db: DatabaseSync, data: Discovery): RepositoryId | null {
  const { config, commonDir } = data;
  if (!commonDir) {
    const prior = db.prepare("SELECT id FROM repositories WHERE path=?").all(config.path);
    return prior.length === 1 ? prior[0]!.id as RepositoryId : null;
  }
  const previous = db.prepare("SELECT id FROM repositories WHERE common_dir=?").get(commonDir);
  if (data.issues.includes("duplicate")) return (previous?.id as RepositoryId | undefined) ?? null;
  const id: RepositoryId = previous ? previous.id as RepositoryId : `repo_${randomUUID()}`;
  db.prepare(
    "INSERT INTO repositories(id,common_dir,path,name,main_path,target) VALUES(?,?,?,?,?,?) " +
    "ON CONFLICT(common_dir) DO UPDATE SET path=excluded.path, name=excluded.name, " +
    "main_path=coalesce(excluded.main_path, repositories.main_path), target=excluded.target"
  ).run(id, commonDir, config.path, config.name, data.entries[0]?.path ?? null, config.target ?? null);
  db.prepare("DELETE FROM commit_mappings WHERE repo_id=?").run(id);
  const insert = db.prepare("INSERT INTO commit_mappings VALUES(?,?,?,?,?)");
  for (const map of config.mappings) insert.run(id, map.old, map.mapped, map.source, map.confirmedAt);
  return id;
}

interface Active {
  id: WorktreeId;
  admin_dir: string;
  identity: string;
  path: string;
  generation: number;
  first_seen: string;
  last_seen: string;
  missing_since: string | null;
}

// 初回観測や比較先の変化、取得失敗は作業の進展に数えない。
// 旧版の履歴では時刻が未記録なので、直近の変化まで遡って一度だけ補う。
function gitChangedAt(db: DatabaseSync, id: WorktreeId, current: Inspection, at: string) {
  let newer: Pick<Inspection, "branch" | "head" | "changes"> = current;
  for (const record of db.prepare("SELECT payload FROM observations WHERE worktree_id=? ORDER BY id DESC").iterate(id)) {
    const previous = JSON.parse(String(record.payload)) as Observation;
    if (previous.presence !== "registered") continue;
    if (previous.head !== newer.head || previous.branch !== newer.branch ||
        (newer.changes && previous.changes && JSON.stringify(newer.changes) !== JSON.stringify(previous.changes))) return at;
    if (previous.gitChangedAt !== undefined) return previous.gitChangedAt;
    newer = previous;
    at = previous.observedAt;
  }
  return null;
}

function observe(db: DatabaseSync, repo: RepositoryId, entry: Inspection, prior: Active | undefined, at: string): Observation {
  const { identity, ...row } = entry;
  const known = Boolean(identity && row.adminDir);
  let id = prior?.id ?? null;
  let generation = prior?.generation ?? null;
  if (identity && row.adminDir) {
    if (prior) {
      db.prepare("UPDATE worktrees SET path=?, last_seen=?, missing_since=NULL WHERE id=?").run(row.path, at, prior.id);
    } else {
      id = `wt_${randomUUID()}`;
      generation = Number(db.prepare("SELECT coalesce(max(generation),0)+1 AS n FROM worktrees WHERE repo_id=? AND admin_dir=?")
        .get(repo, row.adminDir)!.n);
      db.prepare("INSERT INTO worktrees(id,repo_id,admin_dir,identity,path,generation,first_seen,last_seen) VALUES(?,?,?,?,?,?,?,?)")
        .run(id, repo, row.adminDir, identity, row.path, generation, at, at);
    }
  }
  return {
    ...row, worktreeId: id, generation, observedAt: at,
    gitChangedAt: prior && known ? gitChangedAt(db, prior.id, entry, at) : null,
    firstSeen: prior?.first_seen ?? (known ? at : null), lastSeen: known ? at : prior?.last_seen ?? null,
    presence: known ? "registered" : "unavailable", missingSince: known ? null : prior?.missing_since ?? null, endedAt: null,
  };
}

// 一覧に管理先不明の登録があっても、旧管理先の消失を個別に確認できる。
// 移動後も残る管理先やアクセス拒否を、登録終了の根拠にはしない。
function adminGone(old: Active) {
  try {
    return !statSync(old.admin_dir, { throwIfNoEntry: false });
  } catch {
    return false;
  }
}

function reconcile(db: DatabaseSync, repo: RepositoryId, data: Discovery, at: string, removed?: ReadonlySet<string>): Observation[] {
  if (data.issues.includes("duplicate")) return [];
  const active = db.prepare("SELECT * FROM worktrees WHERE repo_id=? AND ended_at IS NULL").all(repo) as unknown as Active[];
  const remaining = new Set(active);
  const pairs = new Map<Inspection, Active>();
  // 確認できた管理先を先に対応付ける。移動前のパスだけを根拠に別世代に結び付けない。
  for (const entry of data.entries) {
    if (!entry.identity) continue;
    const prior = active.find(w => w.admin_dir === entry.adminDir && w.identity === entry.identity);
    if (prior) {
      pairs.set(entry, prior);
      remaining.delete(prior);
    }
  }
  for (const entry of data.entries) {
    if (entry.identity) continue;
    const prior = [...remaining].find(w => w.path === entry.path && !w.missing_since);
    if (prior) {
      pairs.set(entry, prior);
      remaining.delete(prior);
    }
  }

  const absent: Observation[] = [];
  const listed = !data.focused && !data.issues.length;
  const identified = data.entries.every(entry => entry.identity);
  for (const old of remaining) {
    // 優先走査で省いた場所の存在と最終観測時刻は変更しない。
    const replaced = data.entries.some(row => row.adminDir === old.admin_dir && row.identity !== old.identity);
    if (data.focused && !replaced) continue;
    const complete = listed && (identified || replaced || adminGone(old));
    const previous = db.prepare("SELECT payload FROM observations WHERE worktree_id=? ORDER BY id DESC LIMIT 1").get(old.id)!;
    const last: Observation = JSON.parse(String(previous.payload));
    const since = old.missing_since ?? (complete || replaced ? at : null);
    // 明示削除が成功し、全件走査でも管理先が消えたと確認した場所だけ待機を省く。
    const confirmed = removed?.has(old.id) && adminGone(old);
    const endedAt = complete && since && (confirmed || Date.parse(at) - Date.parse(since) >= 30000) ? at : null;
    db.prepare("UPDATE worktrees SET missing_since=?, ended_at=? WHERE id=?").run(since, endedAt, old.id);
    absent.push({
      ...last, presence: endedAt ? "ended" : since ? "missing" : "unavailable",
      observedAt: at, missingSince: since, endedAt, changes: null, reachable: null,
      integration: { state: "pending", reason: since ? "missing" : "unavailable" },
      issues: complete ? [] : [data.issues[0] ?? "unavailable"],
    });
  }
  const rows = data.entries.map(row => observe(db, repo, row, pairs.get(row), at));
  return [...rows, ...absent];
}

export function sequence(db: DatabaseSync) {
  return Number(db.prepare("SELECT coalesce(max(seq),0) AS n FROM scans").get()!.n);
}

export function saveScan(db: DatabaseSync, before: number, scanId: string, key: string, at: string, data: Discovery[],
  removed?: ReadonlySet<string>): Scan {
  db.exec("BEGIN IMMEDIATE");
  try {
    const replay = readScan(db, scanId, key);
    if (replay) {
      db.exec("COMMIT");
      return replay;
    }
    if (before !== sequence(db)) throw new StorageError("別の走査が先に保存されました。再走査してください");
    const partial = data.some(d => d.issues.length || d.entries.some(row => row.issues.length));
    db.prepare("INSERT INTO scans(scan_id,observed_at,config_key,partial) VALUES(?,?,?,?)").run(scanId, at, key, +partial);
    const saveRepo = db.prepare("INSERT INTO scan_repositories VALUES(?,?,?,?)");
    const saveRow = db.prepare("INSERT INTO observations(scan_id,position,worktree_id,payload) VALUES(?,?,?,?)");
    const savedRepos = new Set<RepositoryId>();
    data.forEach((discovery, position) => {
      const { config, commonDir, candidates, issues, attempts } = discovery;
      const repositoryId = register(db, discovery);
      const summary = { repositoryId, path: config.path, name: config.name, commonDir, target: config.target ?? null,
        candidates, issues, attempts, ...(discovery.focused && { focused: true }) };
      saveRepo.run(scanId, position, repositoryId, JSON.stringify(summary));
      if (!repositoryId || savedRepos.has(repositoryId)) return;
      savedRepos.add(repositoryId);
      for (const row of reconcile(db, repositoryId, discovery, at, removed)) {
        saveRow.run(scanId, position, row.worktreeId, JSON.stringify(row));
      }
    });
    const saved = readScan(db, scanId)!;
    db.exec("COMMIT");
    return saved;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}
