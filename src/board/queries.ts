import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { RepositoryId } from "../contracts.ts";
import { sequence } from "../git/database.ts";
import type { Observation, Repository, RepositoryResult } from "../git/model.ts";
import type { BoardRow, Project, Snapshot } from "./model.ts";

function snapshot(json: string): Snapshot {
  const { adminDir, ...value } = JSON.parse(json) as Observation;
  if (value.presence !== "registered") delete value.base;
  return value;
}

export function readProjects(db: DatabaseSync, repositories: Repository[]) {
  const projects: Project[] = [];
  const remaining = new Map(repositories.map(repo => [repo.path, repo]));
  // 個別再取得では他のプロジェクトの直近の観測を維持する。
  const latest = db.prepare(`
    SELECT sr.summary, s.observed_at, max(s.seq) FROM scan_repositories sr
    JOIN scans s ON s.scan_id = sr.scan_id
    WHERE sr.repo_id IS NOT NULL AND json_extract(sr.summary, '$.issues[0]') IS NOT 'duplicate'
    GROUP BY sr.repo_id
    ORDER BY max(s.seq) DESC`).all();
  for (const result of latest) {
    const info: RepositoryResult = JSON.parse(String(result.summary));
    const config = remaining.get(info.path);
    if (!info.repositoryId) continue;
    remaining.delete(info.path);
    projects.push({
      id: info.repositoryId, path: info.path, name: config?.name ?? info.name,
      target: config ? config.target ?? null : info.target,
      monitoring: Boolean(config), candidates: info.candidates, overrides: config?.worktreeParents ?? {},
      issues: info.issues, observedAt: String(result.observed_at),
    });
  }
  const lastAttempt = db.prepare(`
    SELECT sr.summary, s.observed_at FROM scan_repositories sr JOIN scans s ON sr.scan_id=s.scan_id
    WHERE json_extract(sr.summary, '$.path')=? ORDER BY s.seq DESC LIMIT 1`);
  for (const repo of remaining.values()) {
    // 初回走査に失敗して共通ディレクトリが分からない設定も、解除・再取得できるようにする。
    const result = lastAttempt.get(repo.path);
    projects.push({
      id: `repo_pending_${createHash("sha256").update(repo.path).digest("hex").slice(0, 32)}`,
      path: repo.path, name: repo.name, target: repo.target ?? null, monitoring: true,
      candidates: [], overrides: repo.worktreeParents,
      issues: result ? JSON.parse(String(result.summary)).issues : [],
      observedAt: result ? String(result.observed_at) : null,
    });
  }
  return projects.sort((a, b) => a.name.localeCompare(b.name, "ja") || a.id.localeCompare(b.id));
}

export function readRows(db: DatabaseSync, projects: Project[]) {
  const active = new Set(projects.filter(p => p.monitoring).map(p => p.id));
  const rows: BoardRow[] = [];
  // 終了を確認した日の「判定保留」と最終確認できた判定を別々に扱う。
  const saved = db.prepare(`
    SELECT w.id, w.repo_id, w.ended_at,
      (SELECT o.payload FROM observations o WHERE o.worktree_id=w.id ORDER BY o.id DESC LIMIT 1) AS payload
    FROM worktrees w`).all();
  const lastSeen = db.prepare(`
    SELECT payload FROM observations WHERE worktree_id=? AND json_extract(payload,'$.presence')='registered'
    ORDER BY id DESC LIMIT 1`);
  for (const item of saved) {
    const projectId = item.repo_id as RepositoryId;
    const id = String(item.id);
    const archived = item.ended_at ? "ended" : active.has(projectId) ? null : "stopped";
    const latest = snapshot(String(item.payload));
    const past = archived && latest.presence !== "registered" ? lastSeen.get(id) : undefined;
    rows.push({ id, projectId, archived, endedAt: item.ended_at as string | null, sessions: [],
      snapshot: past ? snapshot(String(past.payload)) : latest });
  }
  // 管理先を照合できなかった場所には、同じパスの古いIDを流用しない。
  for (const item of db.prepare(`
    SELECT o.id, sr.repo_id, o.payload FROM observations o
    JOIN scan_repositories sr ON sr.scan_id=o.scan_id AND sr.position=o.position
    WHERE o.worktree_id IS NULL AND sr.scan_id = (
      SELECT r.scan_id FROM scan_repositories r JOIN scans s ON r.scan_id=s.scan_id
      WHERE r.repo_id=sr.repo_id ORDER BY s.seq DESC LIMIT 1)`).all()) {
    const projectId = item.repo_id as RepositoryId;
    if (active.has(projectId)) rows.push({ id: "ob_" + item.id, projectId,
      snapshot: snapshot(String(item.payload)), archived: null, endedAt: null, sessions: [] });
  }
  return rows;
}

export function readState(db: DatabaseSync, repositories: Repository[]) {
  const projects = readProjects(db, repositories);
  const rows = readRows(db, projects);
  const partial = projects.some(p => p.monitoring && p.issues.length) ||
    rows.some(row => !row.archived && row.snapshot.issues.length);
  const observedAt = db.prepare("SELECT observed_at FROM scans ORDER BY seq DESC LIMIT 1").get()?.observed_at;
  return { projects, rows, sequence: sequence(db), partial, observedAt: observedAt ? String(observedAt) : null };
}

export function timeline(db: DatabaseSync, row: BoardRow) {
  if (!row.snapshot.worktreeId) return [row.snapshot];
  const events: Snapshot[] = [];
  let previous: string | undefined;
  for (const record of db.prepare(
    "SELECT payload FROM observations WHERE worktree_id=? ORDER BY id"
  ).iterate(row.snapshot.worktreeId)) {
    const observation = snapshot(String(record.payload));
    const { observedAt, lastSeen, ...state } = observation;
    const key = JSON.stringify(state);
    if (previous !== key) events.push(observation);
    previous = key;
  }
  return events.reverse();
}
