import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { targetTurn } from "../activity/store.ts";
import { boardReport, requestId, source, taskId, turnRef, worktreeId, type BoardReport, type Source, type TaskId, type WorktreeId } from "../contracts.ts";
import { oid, type Observation } from "../git/model.ts";
import type { Content, Decision, Outcome, Reason, Receipt, Reporter, Task } from "./model.ts";

const message = z.strictObject({
  source, at: z.iso.datetime({ precision: 3 }), observedHead: oid,
});
const target = z.strictObject({ turnRef, worktreeId });
export const envelope = z.union([message.extend({ report: boardReport }), message.extend({ target })]);
export type Envelope = z.infer<typeof envelope>;

export function destination(message: Envelope) {
  return ("report" in message ? message.report : message.target).worktreeId;
}

export interface StoredReport {
  seq: number;
  task_id: TaskId | null;
  worktree_id: WorktreeId;
  source: Reporter;
  session_key: string | null;
  turn_ref: string | null;
  reported_at: string;
  payload: string;
  revision: number | null;
  status: Outcome;
  reason: Reason | null;
  decision: Decision | null;
  resolved_at: string | null;
  adopted_from: string | null;
}

export function content(row: StoredReport): Content {
  const { title, stage, worktreeId, head, next, verification } = JSON.parse(row.payload) as BoardReport;
  return { title, stage, worktreeId, head, next, verification, source: row.source,
    session: row.session_key?.slice(8, 16) ?? null, reportedAt: row.reported_at };
}

export function taskAt(db: DatabaseSync, id: TaskId, revision?: number): Task | null {
  const row = db.prepare(`SELECT r.*,t.closed_at FROM reports r JOIN tasks t ON t.id=r.task_id
    WHERE r.task_id=? AND r.revision=coalesce(?,t.revision)`).get(id, revision ?? null) as unknown as
    StoredReport & { closed_at: string | null };
  if (!row) return null;
  const value = content(row);
  return { ...value, taskId: id, revision: row.revision!,
    closedAt: closed(value.stage) ? row.closed_at ?? row.reported_at : null };
}

function closed(stage: BoardReport["stage"]) {
  return stage === "done" || stage === "cancelled";
}

export function primaryTask(db: DatabaseSync, id: WorktreeId) {
  return db.prepare("SELECT task_id FROM task_worktrees WHERE worktree_id=? AND ended_at IS NULL")
    .get(id)?.task_id as TaskId | undefined;
}

export function turnOrigin(db: DatabaseSync, source: Source, ref: string) {
  return db.prepare(`SELECT e.worktree_id,e.session_key,w.repo_id FROM events e JOIN worktrees w ON w.id=e.worktree_id
    WHERE e.source=? AND e.turn_ref=? AND e.kind='turn.started' AND e.held IS NULL AND e.parent_key IS NULL`)
    .get(source, ref);
}

export function sameProject(db: DatabaseSync, worktree: WorktreeId, task: TaskId) {
  return !!db.prepare("SELECT 1 FROM worktrees w JOIN tasks t ON t.repo_id=w.repo_id WHERE w.id=? AND t.id=?")
    .get(worktree, task);
}

function stored(db: DatabaseSync, request: string) {
  return db.prepare("SELECT * FROM reports WHERE request_id=?").get(request) as unknown as StoredReport | undefined;
}

// 同じ要求IDの本文や製品を差し替えた場合は、先の結果をそのまま返さない。
export function receipt(db: DatabaseSync, source: Reporter, report: BoardReport, replay = true): Receipt | undefined {
  const row = stored(db, report.requestId);
  if (!row) return;
  if (source !== row.source || JSON.stringify(report) !== row.payload) return { status: "invalid" };
  if (row.decision === "accept") {
    const adopted = db.prepare("SELECT task_id,revision FROM reports WHERE adopted_from=?").get(report.requestId)!;
    return { status: "duplicate", taskId: adopted.task_id as TaskId, revision: Number(adopted.revision) };
  }
  return { status: replay && row.status === "accepted" ? "duplicate" : row.status,
    ...(row.task_id && { taskId: row.task_id }), ...(row.revision && { revision: row.revision }),
    ...(row.reason && { reason: row.reason }) };
}

function atomic<T>(db: DatabaseSync, save: () => T): T {
  db.exec("BEGIN IMMEDIATE");
  try {
    const result = save();
    db.exec("COMMIT");
    return result;
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

export function applyTarget(db: DatabaseSync, source: Source, input: z.infer<typeof target>, at: string) {
  return atomic(db, () => {
    const turn = turnOrigin(db, source, input.turnRef);
    return !!turn && targetTurn(db, source, String(turn.session_key), input.turnRef, input.worktreeId, at);
  });
}

function detach(db: DatabaseSync, id: WorktreeId, at: string, archive?: { digest: string | null }) {
  db.prepare(`UPDATE task_worktrees SET ended_at=?, reason='archived',
    last_revision=(SELECT revision FROM tasks WHERE id=task_id),
    archive_observation_id=CASE WHEN ? THEN (SELECT max(id) FROM observations WHERE worktree_id=?) END,
    archive_digest=?,
    observation_id=coalesce(observation_id, (SELECT max(id) FROM observations WHERE worktree_id=?
      AND json_extract(payload,'$.presence')='registered'))
    WHERE worktree_id=? AND ended_at IS NULL`).run(at, +!!archive, id, archive?.digest ?? null, id, id);
}

// 同じ場所を使い回しても、操作できるのは最後の関連だけ。版4以前の保管は当時の観測を使う。
export function latestLink(db: DatabaseSync, place: WorktreeId) {
  const link = db.prepare(`SELECT l.*,t.revision,t.closed_at,o.payload FROM task_worktrees l
    JOIN tasks t ON t.id=l.task_id
    LEFT JOIN observations o ON o.id=coalesce(l.archive_observation_id,l.observation_id) AND o.worktree_id=l.worktree_id
    WHERE l.worktree_id=? ORDER BY l.id DESC LIMIT 1`).get(place);
  if (!link || (link.reason !== "archived" && (link.ended_at || !link.closed_at))) return null;
  const archived = link.reason === "archived";
  const id = "history_" + link.id;
  return { id, archived, taskId: link.task_id as TaskId, revision: link.revision as number,
    // 再度保管した同一版に、取り消し前の画面から操作を適用しない。
    key: id + "_" + link.revision + "_" + (archived ? link.archive_observation_id ?? "old" : "active"),
    digest: link.archive_digest as string | null,
    snapshot: link.payload ? JSON.parse(String(link.payload)) as Observation : null,
    stale: archived && link.last_revision !== link.revision };
}

function link(db: DatabaseSync, task: TaskId, place: WorktreeId, stage: BoardReport["stage"], at: string) {
  const role = stage === "reviewing" ? "review" : "work";
  db.prepare("INSERT INTO task_worktrees(task_id,worktree_id,role,started_at) VALUES(?,?,?,?)")
    .run(task, place, role, at);
}

// 競合後に最初に受理した版までを調べる。起動時も当時の範囲で判定し、その後の引き継ぎに左右されない。
export function resolveSelfConflicts(db: DatabaseSync, task?: TaskId) {
  const resolve = db.prepare(`UPDATE reports AS c SET decision='keep', resolved_at=next.reported_at
    FROM reports AS next
    WHERE c.status='conflict' AND c.reason='revision' AND c.decision IS NULL
      AND c.source IN ('claude','codex') AND c.session_key IS NOT NULL AND c.turn_ref IS NOT NULL
      AND json_extract(c.payload,'$.defer') IS NULL
      ${task ? "AND c.task_id=?" : ""}
      AND next.task_id=c.task_id AND next.revision=(
        SELECT min(r.revision) FROM reports r WHERE r.task_id=c.task_id AND r.seq>c.seq)
      AND next.reported_at>=c.reported_at
      -- 期待版を追い越した版があり、その全てと後続の版が同じ場所・同じ応答の直接報告に限る。
      AND next.revision>json_extract(c.payload,'$.expectedRevision')+1
      AND NOT EXISTS (
        SELECT 1 FROM reports r WHERE r.task_id=c.task_id
          AND r.revision>json_extract(c.payload,'$.expectedRevision') AND r.revision<=next.revision
          AND (r.source<>c.source OR r.worktree_id<>c.worktree_id OR r.adopted_from IS NOT NULL
            OR r.session_key IS NOT c.session_key OR r.turn_ref IS NOT c.turn_ref))`);
  if (task) resolve.run(task);
  else resolve.run();
}

const occupiedSeries = `(status='accepted' OR (status='pending' AND reason='occupied'
  AND json_extract(payload,'$.create')=1 AND json_extract(payload,'$.defer') IS NULL))`;

// 同じ応答・機能の新規候補だけを更新する。直接受理された続報も区切りになる。
// 受信箱に古い報告が残っていても、送信時刻の新しい方を残す。同時刻だけ保存順で区別する。
export function resolveOccupiedReports(db: DatabaseSync, turn?: { source: Source; session: string; ref: string }) {
  const resolve = db.prepare(`WITH series AS (
    SELECT seq,lead(CASE WHEN decision IS NULL AND adopted_from IS NULL THEN reported_at END) OVER (
      PARTITION BY worktree_id,source,session_key,turn_ref,json_extract(payload,'$.title')
      ORDER BY reported_at,seq) AS next_at
    FROM reports
    WHERE source IN ('claude','codex') AND session_key IS NOT NULL AND turn_ref IS NOT NULL
      ${turn ? "AND source=? AND session_key=? AND turn_ref=?" : ""}
      AND decision IS NOT 'superseded' AND ${occupiedSeries}
  )
  UPDATE reports AS r SET decision='superseded', resolved_at=series.next_at
    FROM series WHERE r.seq=series.seq AND r.status='pending' AND r.task_id IS NULL
      AND r.decision IS NULL AND series.next_at IS NOT NULL`);
  if (turn) resolve.run(turn.source, turn.session, turn.ref);
  else resolve.run();
}

// 判断待ちになってからの件数と最初の保存位置。手動の判断や受理をまたいで数えない。
export function occupiedGroup(db: DatabaseSync, row: StoredReport) {
  if (row.reason !== "occupied" || row.task_id || row.decision || !row.session_key || !row.turn_ref) return;
  let count = 1, first = row.seq;
  const previous = db.prepare(`SELECT seq,decision FROM reports
    WHERE source=? AND session_key=? AND turn_ref=? AND worktree_id=?
      AND json_extract(payload,'$.title')=? AND (reported_at,seq)<(?,?) AND ${occupiedSeries}
    ORDER BY reported_at DESC,seq DESC`);
  for (const r of previous.iterate(row.source, row.session_key, row.turn_ref, row.worktree_id,
    content(row).title, row.reported_at, row.seq)) {
    if (r.decision !== "superseded") break;
    count++;
    first = Math.min(first, Number(r.seq));
  }
  return { count, first };
}

function record(db: DatabaseSync, source: Reporter, report: BoardReport, at: string, head: string | null,
  adoption?: StoredReport): Receipt {
  const place = report.worktreeId;
  let id = report.taskId;
  const tree = db.prepare("SELECT repo_id,ended_at,missing_since FROM worktrees WHERE id=?").get(place);
  if (!tree || (id && !sameProject(db, place, id))) return { status: "invalid" };
  const turn = report.turnRef && source !== "user" ? turnOrigin(db, source, report.turnRef) : undefined;
  if (turn && turn.repo_id !== tree.repo_id) return { status: "invalid" };
  const current = primaryTask(db, place);
  const target = id ? taskAt(db, id) : null;
  const active = id && db.prepare("SELECT 1 FROM task_worktrees WHERE task_id=? AND ended_at IS NULL").get(id);
  let reason: Reason | null = null;
  let revision: number | null = null;
  let status: Outcome = "accepted";

  if (!head || tree.ended_at || tree.missing_since) reason = "unavailable";
  else if (report.head !== head) reason = "head";
  else if (report.turnRef && !turn && !adoption) reason = "turn";
  else if (target && target.revision !== report.expectedRevision) reason = "revision";
  else if (report.defer) reason = "deferred";
  else if (target && (target.closedAt || !active) && !report.resume &&
      !(closed(report.stage) && (source === "user" || adoption))) reason = "closed";
  else if (current && current !== id && !taskAt(db, current)?.closedAt && !adoption) reason = "occupied";

  if (reason) {
    status = reason === "revision" ? "conflict" : reason === "head" || reason === "unavailable" ? "outdated" : "pending";
  } else {
    if (!id) {
      id = `task_${randomUUID()}`;
      db.prepare("INSERT INTO tasks(id,repo_id,revision) VALUES(?,?,0)").run(id, tree.repo_id!);
    }
    if (current !== id) {
      if (current) detach(db, place, at);
      link(db, id, place, report.stage, at);
    }
    revision = report.expectedRevision + 1;
    const ended = closed(report.stage);
    db.prepare("UPDATE tasks SET revision=?,closed_at=? WHERE id=?").run(revision, ended ? at : null, id);
    // 完了した時点の Git を控える。再開時だけ固定を外す。
    db.prepare(`UPDATE task_worktrees SET observation_id=CASE WHEN ? THEN
      coalesce(observation_id, (SELECT max(o.id) FROM observations o WHERE o.worktree_id=task_worktrees.worktree_id
        AND json_extract(o.payload,'$.presence')='registered')) END
      WHERE task_id=? AND ended_at IS NULL`).run(+ended, id);
  }
  db.prepare(`INSERT INTO reports(request_id,task_id,worktree_id,source,session_key,turn_ref,reported_at,
    payload,revision,status,reason,adopted_from) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`)
    .run(report.requestId, id ?? null, place, source, adoption?.session_key ?? turn?.session_key ?? null,
      report.turnRef ?? null, adoption?.reported_at ?? at, JSON.stringify(report), revision, status, reason,
      adoption ? (JSON.parse(adoption.payload) as BoardReport).requestId : null);
  if (turn && report.turnRef && source !== "user" && !adoption) {
    if (status === "accepted") {
      targetTurn(db, source, String(turn.session_key), report.turnRef, place, at);
      if (report.taskId) resolveSelfConflicts(db, report.taskId);
    }
    if (status === "accepted" || (reason === "occupied" && report.create)) {
      resolveOccupiedReports(db, { source, session: String(turn.session_key), ref: report.turnRef });
    }
  }
  return receipt(db, source, report, false)!;
}

export function applyReport(db: DatabaseSync, source: Reporter, input: unknown, at: string, head: string | null) {
  const report = boardReport.parse(input);
  return atomic(db, () => receipt(db, source, report) ?? record(db, source, report, at, head));
}

const revision = z.int().nonnegative();
const place = { worktreeId, expectedRevision: revision };
export const historyKey = z.string().max(80).regex(/^history_\d+_\d+_(?:\d+|old|active)$/);
export const association = z.union([
  z.strictObject({ ...place, action: z.enum(["link", "archive"]) }),
  z.strictObject({ ...place, action: z.literal("undoArchive"), historyKey }),
  z.strictObject({ ...place, action: z.enum(["accept", "attach", "keep"]), requestId,
    primary: z.strictObject({ taskId, revision }).nullable(), resume: z.literal(true).optional() }),
]);

// 選択肢を表示した後で作業や版が変わっていれば、古い画面からの決定を適用しない。
export function associate(db: DatabaseSync, id: TaskId | null, input: z.infer<typeof association>, at: string,
  head: string | null, archive?: { digest: string | null }) {
  return atomic(db, () => {
    const place = input.worktreeId;
    const primary = primaryTask(db, place);
    const task = id && taskAt(db, id);
    if ((id && !sameProject(db, place, id)) || (task?.revision ?? 0) !== input.expectedRevision) return false;
    if (input.action === "archive") {
      if (!id || primary !== id) return false;
      detach(db, place, at, archive);
      return true;
    }
    if (input.action === "undoArchive") {
      const link = latestLink(db, place);
      if (!task || primary || !link?.archived || link.taskId !== id || link.stale ||
          link.key !== input.historyKey || !head || link.snapshot?.head !== head || !archive || link.digest !== archive.digest) return false;
      // 元の関連を開き直す。報告、検証、終了時刻、完了時に固定した観測には触れない。
      return db.prepare(`UPDATE task_worktrees SET ended_at=NULL,reason=NULL,last_revision=NULL,
        archive_observation_id=NULL,archive_digest=NULL,observation_id=CASE WHEN ? THEN observation_id END
        WHERE id=(SELECT max(id) FROM task_worktrees WHERE worktree_id=?) AND task_id=? AND reason='archived'`)
        .run(+!!task.closedAt, place, task.taskId).changes === 1;
    }
    if (input.action === "link") {
      if (!task || task.closedAt || primary || !head) return false;
      link(db, task.taskId, place, task.stage, at);
      return true;
    }
    if (!("requestId" in input) || (primary ?? null) !== (input.primary?.taskId ?? null) ||
        (primary && taskAt(db, primary)?.revision !== input.primary?.revision)) return false;
    const row = stored(db, input.requestId);
    if (!row || row.task_id !== id || row.worktree_id !== place || row.decision ||
        !["pending", "conflict"].includes(row.status)) return false;
    let resolvedTask = id;
    if (input.action !== "keep") {
      const original: BoardReport = JSON.parse(row.payload);
      if (!head || original.head !== head || (task?.closedAt && !closed(original.stage) && !input.resume)) return false;
      const attach = input.action === "attach";
      if (attach && (!original.create || !primary || taskAt(db, primary)?.closedAt)) return false;
      const next = boardReport.parse({ ...original, requestId: "req_" + randomUUID(), defer: undefined,
        expectedRevision: input.expectedRevision, resume: input.resume,
        ...(attach && { create: undefined, taskId: primary, expectedRevision: input.primary!.revision }) });
      const result = record(db, row.source, next, at, head, row);
      if (result.status !== "accepted") throw new Error("報告を採用できません。");
      resolvedTask = result.taskId!;
    }
    db.prepare("UPDATE reports SET decision=?,resolved_at=?,task_id=? WHERE request_id=?")
      .run(input.action === "keep" ? "keep" : "accept", at, resolvedTask, input.requestId);
    return true;
  });
}
