import type { DatabaseSync } from "node:sqlite";
import type { ActivityEvent, Source, WorktreeId } from "../contracts.ts";
import { isAction, isFollowUp, type Activity, type ActivityRecord, type BoardRow, type Session } from "../board/model.ts";
import { digest } from "./files.ts";
import { pendingPermission, permissionDelay } from "./permission.ts";

export const silence = 600_000;
export const activityStates = {
  "session.started": "idle", "session.ended": "ended", "turn.started": "running",
  "turn.stopped": "stopped", "turn.question": "awaiting_answer", "turn.interrupted": "interrupted", "turn.failed": "failed",
  "turn.action": "awaiting_action",
  "tool.used": "running", "tool.failed": "running", "permission.requested": "permission",
  "question.asked": "running", "question.waiting": "running", "question.resolved": "running",
  "child.started": "running", "child.stopped": "ended",
} as const;

// 同じ応答の質問とその解除だけを照合する。並行するツールや保留・再送で上書きしない。
const latestQuestion = `(SELECT e.kind FROM events e WHERE e.source=b.source AND e.session_key=b.session_key
  AND e.turn_ref=b.turn_ref AND e.worktree_id=b.worktree_id AND e.held IS NULL
  AND e.kind LIKE 'question.%' ORDER BY e.seq DESC LIMIT 1)`;

interface Binding {
  id: number;
  worktree_id: WorktreeId;
  hook_worktree_id: WorktreeId | null;
  last_at: string;
  ordinal: number;
  state: Activity;
  turn_ref: NonNullable<ActivityEvent["turnRef"]> | null;
  ended_at: string | null;
}

// 開始を照合した親の応答だけを、進捗と同じトランザクションで付け替える。
// 遅れて届いた指定で次の応答や別の会話を移さない。稼働状態や時刻・連番も進めない。
export function targetTurn(db: DatabaseSync, source: Source, session: string, ref: string, place: WorktreeId, at: string) {
  const current = db.prepare(`SELECT b.id,b.worktree_id FROM bindings b
    JOIN worktrees w ON w.id=b.worktree_id JOIN worktrees t ON t.id=? AND t.repo_id=w.repo_id
    WHERE b.id=(SELECT max(id) FROM bindings WHERE source=? AND session_key=?)
      AND b.turn_ref=? AND b.parent_key IS NULL AND (b.target_at IS NULL OR b.target_at<?)
      AND t.ended_at IS NULL AND t.missing_since IS NULL`).get(place, source, session, ref, at);
  if (!current) return false;
  db.prepare(`UPDATE bindings SET hook_worktree_id=coalesce(hook_worktree_id,worktree_id),worktree_id=?,target_at=?
    WHERE id=?`).run(place, at, current.id!);
  if (current.worktree_id === place) return false;
  db.prepare(`UPDATE events SET worktree_id=? WHERE source=? AND session_key=? AND turn_ref=?
    AND worktree_id=? AND parent_key IS NULL AND held IS NULL`).run(place, source, session, ref, current.worktree_id!);
  return true;
}

function atTarget(event: ActivityEvent, prior: Binding | undefined): ActivityEvent {
  if (!prior?.turn_ref || event.parentKey || event.uncertain ||
      (event.worktreeId !== prior.worktree_id && event.worktreeId !== prior.hook_worktree_id)) return event;
  // 圧縮時の再開とセッション終了は応答IDがなくても、今の応答を維持する。
  // 作業先指定と同じ巡回で先に取り込んだ場合も、同じ参照で照合できるようにする。
  const session = event.kind === "session.ended" || (event.kind === "session.started" &&
    (prior.state === "running" || prior.state === "permission" || isAction(prior.state)));
  if (event.turnRef ? event.turnRef !== prior.turn_ref : !session) return event;
  if (event.worktreeId === prior.worktree_id && event.turnRef) return event;
  return { ...event, worktreeId: prior.worktree_id, turnRef: prior.turn_ref };
}

function hold(event: ActivityEvent, prior: Binding | undefined): ActivityRecord["held"] {
  if (event.uncertain) return event.uncertain;
  if (event.kind.startsWith("child.") && !event.parentKey) return "role";
  const starts = event.kind === "turn.started" || event.kind === "session.started" || event.kind === "child.started";
  if (!starts && event.kind.startsWith("turn.") && !event.turnRef) return "turn";
  if (!prior) return null;
  if (event.observedAt < prior.last_at || (event.ordinal && prior.ordinal >= event.ordinal)) return "order";
  if (starts) return null;
  if (prior.ended_at) return "closed";
  if (prior.worktree_id !== event.worktreeId) return "place";
  if (event.turnRef && prior.turn_ref && prior.turn_ref !== event.turnRef) return "turn";
  if ((isFollowUp(prior.state) || ["stopped", "interrupted", "failed"].includes(prior.state)) && event.kind !== "session.ended" &&
      event.kind !== "child.stopped") return "closed";
  return null;
}

// 履歴、関連付けの切り替え、現在値を同時に確定する。ファイルの除去・通知は呼び出し元で確定後に行う。
export function applyEvents(db: DatabaseSync, events: ActivityEvent[], now = new Date().toISOString()) {
  const changed = new Set<string>();
  const rescan = new Set<string>();
  const current = db.prepare("SELECT * FROM bindings WHERE source=? AND session_key=? ORDER BY id DESC LIMIT 1");
  const question = db.prepare(`SELECT ${latestQuestion} AS kind FROM bindings b WHERE id=?`);
  const insert = db.prepare(`INSERT INTO events(event_id,source,session_key,parent_key,ordinal,turn_ref,
    worktree_id,kind,observed_at,received_at,held) VALUES(?,?,?,?,?,?,?,?,?,?,?) ON CONFLICT(event_id) DO NOTHING`);
  db.exec("BEGIN IMMEDIATE");
  try {
    for (const event of events.toSorted((a, b) => a.observedAt.localeCompare(b.observedAt) ||
        (a.ordinal ?? 0) - (b.ordinal ?? 0))) {
      const prior = current.get(event.source, event.sessionKey) as unknown as Binding | undefined;
      const e = atTarget(event, prior);
      const held = hold(e, prior);
      const kind = !held && e.source === "codex" && e.kind === "turn.stopped" && prior &&
        question.get(prior.id)?.kind === "question.asked" ? "turn.question" : e.kind;
      if (!insert.run(e.eventId, e.source, e.sessionKey, e.parentKey ?? null, e.ordinal ?? 0, e.turnRef ?? null,
        e.worktreeId, kind, e.observedAt, now, held).changes) continue;
      changed.add(e.worktreeId);
      if (held) continue;

      const active = prior && !prior.ended_at;
      const moved = active && prior.worktree_id !== e.worktreeId;
      // CLI は Stop の直後に終了することがある。セッションを閉じても未処理の依頼は残す。
      if (prior && isAction(prior.state)) {
        if (e.kind === "session.ended") {
          db.prepare("UPDATE bindings SET ended_at=? WHERE id=?").run(e.observedAt, prior.id);
          continue;
        }
        if (e.kind === "session.started" && prior.worktree_id === e.worktreeId) continue;
        if (prior.ended_at) {
          db.prepare("UPDATE bindings SET state='ended' WHERE id=?").run(prior.id);
          changed.add(prior.worktree_id);
        }
      }
      if (moved) {
        db.prepare("UPDATE bindings SET state='moved', ended_at=? WHERE id=?").run(e.observedAt, prior.id);
        changed.add(prior.worktree_id);
      }
      // 圧縮などによる SessionStart は、同じ場所で進行中の応答を待機に戻さない。
      const keep = active && !moved && e.kind === "session.started" &&
        (prior.state === "running" || prior.state === "permission");
      const state = keep ? prior.state : activityStates[kind];
      const end = state === "ended" ? e.observedAt : null;
      const turn = keep ? prior.turn_ref : e.turnRef ??
        (active && !moved && !e.kind.endsWith(".started") ? prior.turn_ref : null);
      if (active && !moved) {
        db.prepare(`UPDATE bindings SET last_at=?, ordinal=?, state=?, turn_ref=?, ended_at=?,
          hook_worktree_id=CASE WHEN turn_ref=? THEN hook_worktree_id END,
          target_at=CASE WHEN turn_ref=? THEN target_at END WHERE id=?`)
          .run(e.observedAt, e.ordinal ?? 0, state, turn, end, turn, turn, prior.id);
      } else {
        db.prepare(`INSERT INTO bindings(source,session_key,parent_key,worktree_id,started_at,last_at,
          ordinal,state,turn_ref,ended_at) VALUES(?,?,?,?,?,?,?,?,?,?)`)
          .run(e.source, e.sessionKey, e.parentKey ?? null, e.worktreeId, e.observedAt, e.observedAt,
            e.ordinal ?? 0, state, turn, end);
      }
      if (e.kind.startsWith("turn.") || e.kind.startsWith("tool.")) rescan.add(e.worktreeId);
    }
    db.exec("COMMIT");
    return { changed, rescan };
  } catch (error) {
    if (db.isTransaction) db.exec("ROLLBACK");
    throw error;
  }
}

function short(key: string) { return key.slice(8, 16); }

// 短縮表示が同じ会話も区別する。保持期限で通知履歴が消えた後も現在の質問を操作できる。
function questionId(b: Record<string, unknown>) {
  if (!isFollowUp(b.state) || b.parent_key || (b.ended_at && !isAction(b.state)) || !b.turn_ref) return;
  return digest(String(b.session_key), "question", String(b.worktree_id), String(b.id), String(b.turn_ref),
    String(b.last_at), String(b.ordinal));
}

export function setQuestionHandled(db: DatabaseSync, place: string, id: string, handled: boolean) {
  const binding = db.prepare(`SELECT * FROM bindings WHERE worktree_id=?
    AND parent_key IS NULL AND state IN ('awaiting_answer','question_handled','awaiting_action','action_handled')`)
    .all(place).find(b => questionId(b) === id);
  if (!binding) return false;
  const action = isAction(binding.state);
  const state = action ? (handled ? "action_handled" : "awaiting_action") : (handled ? "question_handled" : "awaiting_answer");
  if (binding.state === state) return true;
  // フックの日時・順序と報告は維持し、画面を開いた後の別の質問には適用しない。
  return db.prepare(`UPDATE bindings SET state=? WHERE id=? AND worktree_id=? AND turn_ref=?
    AND last_at=? AND ordinal=? AND state=?`).run(state, binding.id!, place,
      binding.turn_ref!, binding.last_at!, binding.ordinal!, binding.state!).changes === 1;
}

export function currentActivity(state: Activity, at: string, now: number, question: unknown) {
  if (["idle", "running", "permission"].includes(state) && now - Date.parse(at) >= silence) state = "stale";
  const asking = question === "question.asked" || question === "question.waiting";
  if (asking && (state === "stale" || (state === "running" && question === "question.waiting"))) {
    state = "awaiting_answer";
  }
  return { state, ...(asking && state !== "awaiting_answer" && { awaitingReply: true }) };
}

export function attachSessions(db: DatabaseSync, rows: BoardRow[], now: number) {
  const sessions = new Map<string, Session[]>();
  // 終了後は bindings に確定した状態だけを使い、履歴整理後も手動操作を維持する。
  for (const record of db.prepare(`SELECT b.*,
    CASE WHEN b.source='codex' AND b.state IN ('running','permission') THEN ${latestQuestion} END AS question_kind, EXISTS (
      SELECT 1 FROM events e WHERE e.seq=(
        SELECT seq FROM events WHERE worktree_id=b.worktree_id AND held IS NULL AND parent_key IS NULL
          AND kind LIKE 'turn.%' ORDER BY observed_at DESC, seq DESC LIMIT 1)
        AND e.source=b.source AND e.session_key=b.session_key AND e.turn_ref=b.turn_ref
        AND e.kind IN ('turn.stopped','turn.question','turn.action')
        AND NOT EXISTS (SELECT 1 FROM reports r WHERE r.source=e.source AND r.session_key=e.session_key
          AND r.turn_ref=e.turn_ref)
    ) AS missing_report FROM bindings b WHERE id IN
    (SELECT max(id) FROM bindings GROUP BY worktree_id, source, session_key)
    ORDER BY last_at DESC, id DESC`).iterate()) {
    const id = String(record.worktree_id);
    const values = sessions.get(id) ?? [];
    let state = record.state as Activity;
    const at = String(record.last_at);
    const question = questionId(record);
    if (state === "permission" && now - Date.parse(at) < permissionDelay) {
      const pending = pendingPermission(db, String(record.source), String(record.session_key), record.turn_ref as string | null);
      if (now - Date.parse(pending?.at ?? at) < permissionDelay) state = "running";
    }
    values.push({
      source: record.source as Source, key: short(String(record.session_key)),
      parent: record.parent_key ? short(String(record.parent_key)) : null, at,
      missingReport: Boolean(record.missing_report),
      ...(question && { questionId: question }),
      ...currentActivity(state, at, now, record.question_kind),
    });
    sessions.set(id, values);
  }
  const changed: string[] = [];
  for (const row of rows) {
    const next = sessions.get(row.id) ?? [];
    if (JSON.stringify(row.sessions) !== JSON.stringify(next)) {
      changed.push(row.id);
      row.sessions = next;
    }
  }
  return changed;
}

export function activityHistory(db: DatabaseSync, id: string) {
  const history: ActivityRecord[] = [];
  for (const row of db.prepare(`SELECT source,session_key,kind,observed_at,held FROM events
    WHERE worktree_id=? ORDER BY observed_at DESC, ordinal DESC, seq DESC LIMIT 200`).iterate(id)) {
    const previous = history.at(-1);
    const key = short(String(row.session_key));
    if (previous && previous.key === key && previous.source === row.source && previous.held === row.held &&
        previous.kind === row.kind && previous.kind.startsWith("tool.")) {
      previous.count++;
    } else {
      history.push({ source: row.source as Source, key, kind: row.kind as ActivityEvent["kind"],
        at: String(row.observed_at), held: row.held as ActivityRecord["held"], count: 1 });
    }
  }
  return history;
}
