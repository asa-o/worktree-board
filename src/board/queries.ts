import { createHash } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BoardReport, RepositoryId, TaskId, WorktreeId } from "../contracts.ts";
import { content, occupiedGroup, taskAt, type StoredReport } from "../progress/store.ts";
import type { Link, ReportRecord } from "../progress/model.ts";
import { sequence } from "../git/database.ts";
import { canonical } from "../git/inspect.ts";
import { parseList } from "../git/parse.ts";
import { read, type Git } from "../git/read.ts";
import type { Observation, Repository, RepositoryResult } from "../git/model.ts";
import type { BoardRow, Project, Snapshot } from "./model.ts";

// 未走査の初回だけ、登録一覧を先に表示。管理先の照合前に永続IDや変更数を割り当てない。
export async function registrations(git: Git, projects: Project[], now: () => number) {
  const common = new Set<string>();
  const rows: BoardRow[] = [];
  for (const project of projects) {
    try {
      const dir = canonical((await read(git, project.path, "rev-parse", "--path-format=absolute", "--git-common-dir")).trimEnd());
      if (common.has(dir)) continue;
      common.add(dir);
      const entries = parseList(await read(git, project.path, "worktree", "list", "--porcelain", "-z"));
      const observedAt = new Date(now()).toISOString();
      for (const entry of entries) {
        rows.push({ id: "initial_" + rows.length, projectId: project.id, archived: null, endedAt: null, sessions: [],
          snapshot: { ...entry, worktreeId: null, generation: null, observedAt, firstSeen: null, lastSeen: null,
            presence: "registered", missingSince: null, endedAt: null, target: null, targetHead: null, originHead: null,
            integration: { state: "pending", reason: "inspecting" }, changes: null, issues: [], reachable: null } });
      }
    } catch { /* 取得失敗は後続の走査で確定する。 */ }
  }
  return rows;
}

function snapshot(json: string): Snapshot {
  const { adminDir, rootIdentity, ...value } = JSON.parse(json) as Observation;
  if (value.presence !== "registered") {
    delete value.base;
    delete value.tracking;
  }
  return value;
}

export function readProjects(db: DatabaseSync, repositories: Repository[]) {
  const projects: Project[] = [];
  const remaining = new Map(repositories.map(repo => [repo.path, repo]));
  // 個別再取得では他のプロジェクトの直近の観測を維持する。
  const latest = db.prepare(`
    SELECT sr.summary, r.path, s.observed_at, max(s.seq) FROM scan_repositories sr
    JOIN repositories r ON r.id = sr.repo_id
    JOIN scans s ON s.scan_id = sr.scan_id
    WHERE sr.repo_id IS NOT NULL AND json_extract(sr.summary, '$.issues[0]') IS NOT 'duplicate'
    GROUP BY sr.repo_id
    ORDER BY max(s.seq) DESC`).all();
  for (const result of latest) {
    const info: RepositoryResult = JSON.parse(String(result.summary));
    // 保存直後、移動先の走査が終わる前も元のプロジェクトIDを使う。
    const path = String(result.path);
    const config = remaining.get(path);
    if (!info.repositoryId) continue;
    remaining.delete(path);
    projects.push({
      id: info.repositoryId, path, name: config?.name ?? info.name,
      target: config ? config.target ?? null : info.target,
      ...(config?.localOnly && { localOnly: true }), monitoring: Boolean(config), candidates: info.candidates, overrides: config?.worktreeParents ?? {},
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
      path: repo.path, name: repo.name, target: repo.target ?? null, monitoring: true, ...(repo.localOnly && { localOnly: true }),
      candidates: [], overrides: repo.worktreeParents,
      issues: result ? JSON.parse(String(result.summary)).issues : [],
      observedAt: result ? String(result.observed_at) : null,
    });
  }
  return projects.sort((a, b) => a.name.localeCompare(b.name, "ja") || a.id.localeCompare(b.id));
}

// 先端・件名・比較先は同じ観測でそろえ、現在の判定と変更数は取得不可のままにする。
function unavailable(latest: Snapshot, last: Snapshot): Snapshot {
  const { base, tracking, ...record } = last;
  return {
    ...record, presence: latest.presence, observedAt: latest.observedAt, missingSince: latest.missingSince,
    locked: latest.locked, prunable: latest.prunable, issues: latest.issues, integration: latest.integration,
    changes: null, reachable: null,
  };
}

export function readRows(db: DatabaseSync, projects: Project[]) {
  const active = new Set(projects.filter(p => p.monitoring).map(p => p.id));
  const rows: BoardRow[] = [];
  // 終了を確認した日の「判定保留」と最終確認できた判定を別々に扱う。
  const saved = db.prepare(`
    SELECT w.id, w.repo_id, w.ended_at, a.archived_at,
      (SELECT o.payload FROM observations o WHERE o.worktree_id=w.id ORDER BY o.id DESC LIMIT 1) AS payload
    FROM worktrees w LEFT JOIN place_archives a ON a.worktree_id=w.id`).all();
  const lastSeen = db.prepare(`
    SELECT payload FROM observations WHERE worktree_id=? AND json_extract(payload,'$.presence')='registered'
    ORDER BY id DESC LIMIT 1`);
  const described = db.prepare(`
    SELECT payload FROM observations WHERE worktree_id=? AND json_extract(payload,'$.head')=?
      AND json_type(payload,'$.subject') IS NOT NULL ORDER BY id DESC LIMIT 1`);
  for (const item of saved) {
    const projectId = item.repo_id as RepositoryId;
    const id = String(item.id);
    const archived = item.ended_at ? "ended" : item.archived_at ? "manual" : active.has(projectId) ? null : "stopped";
    const latest = snapshot(String(item.payload));
    const past = latest.presence !== "registered" ? lastSeen.get(id) : undefined;
    const last = past && snapshot(String(past.payload));
    // 最終確認時に件名だけ読めなかった場合も、同じ場所・同じ先端からのみ補う。
    // 安全のために伏せた件名（null）は、そのままにする。
    if (last?.head && last.subject === undefined) {
      const prior = described.get(id, last.head);
      if (prior) {
        const commit = snapshot(String(prior.payload));
        if (commit.subject !== undefined) last.subject = commit.subject;
        if (commit.committedAt) last.committedAt = commit.committedAt;
      }
    }
    const row: BoardRow = { id, projectId, archived, endedAt: (item.ended_at ?? item.archived_at) as string | null,
      sessions: [], snapshot: !last ? latest : archived ? last : unavailable(latest, last) };
    if (archived === "manual" && active.has(projectId)) row.archiveAction = "restore";
    if (!archived && !latest.main && !latest.bare && latest.presence !== "registered") row.archiveAction = "archive";
    rows.push(row);
  }
  // 照合前の場所には永続IDを発行しない。同じ登録が残る間だけ再表示を抑え、
  // 後から正常に照合できた場所に未確認の記録を引き継がせない。
  const unverified = new Map<string, BoardRow>();
  const key = (project: RepositoryId, s: Snapshot) => JSON.stringify([project, s.path, s.branch, s.head]);
  for (const item of db.prepare(`
    SELECT o.id, sr.repo_id, o.payload, a.archived_at FROM place_archives a
    JOIN observations o ON o.id=a.observation_id
    JOIN scan_repositories sr ON sr.scan_id=o.scan_id AND sr.position=o.position`).iterate()) {
    const projectId = item.repo_id as RepositoryId;
    const s = snapshot(String(item.payload));
    const row: BoardRow = { id: "ob_" + item.id, projectId, snapshot: s, archived: "manual",
      endedAt: String(item.archived_at), sessions: [] };
    rows.push(row);
    unverified.set(key(projectId, s), row);
  }
  // 管理先未確定の観測は直近の全件走査以降、同じ場所が再取得されるまで元のIDで残す。
  for (const item of db.prepare(`
    WITH last_full AS (
      SELECT sr.repo_id, max(s.seq) AS seq FROM scan_repositories sr JOIN scans s USING(scan_id)
      WHERE json_extract(sr.summary,'$.focused') IS NOT 1 GROUP BY sr.repo_id
    )
    SELECT o.id, sr.repo_id, o.payload FROM observations o
    JOIN scan_repositories sr ON sr.scan_id=o.scan_id AND sr.position=o.position
    JOIN scans s ON s.scan_id=sr.scan_id LEFT JOIN last_full f ON f.repo_id=sr.repo_id
    WHERE o.worktree_id IS NULL AND s.seq>=coalesce(f.seq,0)
      AND NOT EXISTS (SELECT 1 FROM observations newer
        JOIN scan_repositories r ON r.scan_id=newer.scan_id AND r.position=newer.position
        WHERE r.repo_id=sr.repo_id AND newer.id>o.id
          AND json_extract(newer.payload,'$.path')=json_extract(o.payload,'$.path'))`).all()) {
    const projectId = item.repo_id as RepositoryId;
    if (!active.has(projectId)) continue;
    const s = snapshot(String(item.payload));
    const stored = unverified.get(key(projectId, s));
    if (stored) stored.archiveAction = "restore";
    else rows.push({ id: "ob_" + item.id, projectId, snapshot: s, archived: null, endedAt: null, sessions: [],
      ...(!s.main && !s.bare && { archiveAction: "archive" as const }) });
  }
  return rows;
}

function attachTasks(db: DatabaseSync, rows: BoardRow[]) {
  const places = new Map(rows.map(row => [row.id, row]));
  for (const link of db.prepare(`SELECT l.*,t.closed_at,o.payload FROM task_worktrees l
    JOIN tasks t ON t.id=l.task_id LEFT JOIN observations o ON o.id=coalesce(l.archive_observation_id,l.observation_id)
    WHERE l.id IN (SELECT max(id) FROM task_worktrees GROUP BY task_id,worktree_id)
    ORDER BY l.id`).iterate()) {
    const row = places.get(String(link.worktree_id));
    if (!row) continue;
    const task = taskAt(db, link.task_id as TaskId, link.last_revision as number | undefined);
    const progress = { task, conflicts: 0, pending: 0, outdated: 0 };
    if (!link.ended_at || link.reason === "ended") row.progress = progress;
    // 完了と登録終了が重なっても同じ組は一度だけ。再利用後の行とは別のIDで選択できる。
    if (link.reason === "archived" || (!link.ended_at && link.closed_at && !row.archived)) {
      rows.push({ projectId: row.projectId, id: "history_" + link.id, archived: "task", sessions: [], progress: { ...progress },
        ...(!link.ended_at && { alsoCurrent: true }),
        endedAt: (link.archive_observation_id ? link.ended_at : task?.closedAt ?? link.ended_at) as string,
        snapshot: link.payload ? snapshot(String(link.payload)) : row.snapshot });
    }
  }
  for (const r of db.prepare(`SELECT worktree_id,status,count(*) n FROM reports r
    WHERE decision IS NULL AND (status IN ('pending','conflict') OR (status='outdated' AND NOT EXISTS
      (SELECT 1 FROM reports newer WHERE newer.worktree_id=r.worktree_id AND newer.revision IS NOT NULL AND newer.seq>r.seq)))
    GROUP BY worktree_id,status`).iterate()) {
    const row = places.get(String(r.worktree_id));
    if (!row) continue;
    row.progress ??= { task: null, conflicts: 0, pending: 0, outdated: 0 };
    const key = r.status === "conflict" ? "conflicts" : r.status === "pending" ? "pending" : "outdated";
    row.progress[key] = Number(r.n);
  }
}

export function progressHistory(db: DatabaseSync, row: BoardRow) {
  const task = row.progress?.task;
  const reports: ReportRecord[] = [];
  const links: Link[] = [];
  const frozen = row.archived === "task" || row.archived === "ended";
  // 確定した報告は作業をまたいで混ぜず、未採用の候補は送信先で解決できるようにする。
  for (const item of db.prepare(`SELECT r.*,t.revision AS target_revision,t.closed_at,
    NOT EXISTS (SELECT 1 FROM task_worktrees l WHERE l.task_id=r.task_id AND l.ended_at IS NULL) AS inactive
    FROM reports r LEFT JOIN tasks t ON t.id=r.task_id
    WHERE (r.task_id=:task AND (r.revision<=:revision OR r.decision IS NOT NULL))
      OR (r.worktree_id=:place AND r.revision IS NULL AND r.task_id=:task)
      OR (:showCandidates AND r.worktree_id=:place AND r.revision IS NULL AND (
        -- 作業IDのない新規候補とその途中経過は、送信先の履歴にだけ残す。
        (r.task_id IS NULL AND r.reason='occupied') OR
        (r.decision IS NULL AND r.status IN ('pending','conflict')) OR
        (r.decision IS NULL AND r.status='outdated' AND NOT EXISTS (
          SELECT 1 FROM reports newer WHERE newer.worktree_id=r.worktree_id AND newer.revision IS NOT NULL AND newer.seq>r.seq))))
    ORDER BY r.seq DESC`).iterate({ task: task?.taskId ?? null, revision: task?.revision ?? 0,
      place: row.snapshot.worktreeId, showCandidates: +(row.archived !== "task") })) {
    const r = item as unknown as StoredReport;
    if (frozen && row.endedAt && r.reported_at > row.endedAt && !r.revision) continue;
    const report: BoardReport = JSON.parse(r.payload);
    const group = occupiedGroup(db, r);
    reports.push({ ...content(r), taskId: r.task_id, revision: r.revision, requestId: report.requestId,
      status: r.status, reason: r.reason, expectedRevision: report.expectedRevision,
      targetRevision: Number(item.target_revision), requiresResume: !!r.task_id && !!(item.closed_at || item.inactive),
      decision: r.decision, ...(group && { groupSize: group.count }), resolvedAt: r.resolved_at,
      adopted: !!r.adopted_from, resume: !!report.resume });
  }
  if (task) {
    for (const link of db.prepare(`SELECT l.*, (SELECT json_extract(payload,'$.branch') FROM observations o
      WHERE o.worktree_id=l.worktree_id AND o.id<=coalesce(l.archive_observation_id,l.observation_id,o.id)
      ORDER BY id DESC LIMIT 1) branch
      FROM task_worktrees l WHERE task_id=? ORDER BY id`).iterate(task.taskId)) {
      if (frozen && row.endedAt && String(link.started_at) > row.endedAt) continue;
      links.push({ worktreeId: link.worktree_id as WorktreeId, role: link.role as Link["role"],
        startedAt: String(link.started_at), endedAt: link.ended_at as string | null, branch: link.branch as string | null });
    }
  }
  return { reports, links };
}

export function readState(db: DatabaseSync, repositories: Repository[]) {
  const projects = readProjects(db, repositories);
  const rows = readRows(db, projects);
  attachTasks(db, rows);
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
    if (row.archived === "task" && observation.observedAt > row.snapshot.observedAt) break;
    const { observedAt, lastSeen, gitChangedAt, ...state } = observation;
    const key = JSON.stringify(state);
    if (previous !== key) events.push(observation);
    previous = key;
  }
  return events.reverse();
}
