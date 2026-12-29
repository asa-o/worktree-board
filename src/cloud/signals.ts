import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { Board } from "../board/model.ts";
import { signal, type Signal } from "../cloud-contract/sync.ts";
import { content, taskAt, type StoredReport } from "../progress/store.ts";
import { aliases, type Binding } from "./state.ts";

const day = 86400000;
type Trigger = Omit<Signal, "id" | "placeId">;
type Event = {
  seq: number; source: "codex" | "claude"; session_key: string; turn_ref: string;
  worktree_id: string; observed_at: string; kind: string; event_id: string;
};

function transition(source: DatabaseSync, report: StoredReport): Signal["kind"] | undefined {
  if (report.status !== "accepted") {
    if (!report.decision && (report.status === "pending" || report.status === "conflict")) return "decision";
    return;
  }
  if (!report.revision || !report.task_id) return;
  const previous = report.revision > 1 ? taskAt(source, report.task_id, report.revision - 1) : null;
  const value = content(report);
  if (value.verification?.status === "failed" && previous?.verification?.status !== "failed") return "verification_failed";
  if (previous?.stage !== value.stage) {
    switch (value.stage) {
      case "awaiting_review": case "awaiting_test": case "on_hold": case "done": case "awaiting_merge": case "cancelled":
        return value.stage;
    }
  }
}

function delayed(source: DatabaseSync, e: Event): Signal["kind"] | undefined {
  const { source: product, session_key: key, turn_ref: turn } = e;
  const binding = source.prepare("SELECT * FROM bindings WHERE source=? AND session_key=? ORDER BY id DESC LIMIT 1").get(product, key);
  if (!binding || binding.turn_ref !== turn || binding.worktree_id !== e.worktree_id || binding.parent_key) return;
  if (e.kind === "permission.requested") return binding.state === "permission" ? "permission" : undefined;
  const latest = source.prepare(`SELECT seq FROM events WHERE worktree_id=? AND held IS NULL AND parent_key IS NULL
    AND kind LIKE 'turn.%' ORDER BY observed_at DESC,seq DESC LIMIT 1`).get(e.worktree_id);
  if (latest?.seq !== e.seq || binding.state !== "stopped") return;
  const reports = source.prepare("SELECT * FROM reports WHERE source=? AND session_key=? AND turn_ref=?")
    .all(product, key, turn) as unknown as StoredReport[];
  if (!reports.length) return "missing";
  if (reports.some(r => transition(source, r))) return;
  return "stopped";
}

// 送信 DB のトランザクション内で、履歴の位置と候補を一緒に進める。
export function collect(db: DatabaseSync, source: DatabaseSync, board: Board, b: Binding, now: number) {
  const slot = b.slot;
  const identify = aliases(db, slot);
  const rows = board.rows.filter(r => r.projectId === b.project && !r.archived);
  const active = new Map(rows.map(r => [String(r.snapshot.worktreeId), r]));
  function add(cause: string, place: string, data: Trigger) {
    const value = signal.parse({ ...data, id: randomUUID(), placeId: identify(place) });
    db.prepare("INSERT OR IGNORE INTO signal VALUES(?,?,?,?)")
      .run(slot, cause, JSON.stringify(value), Date.parse(data.occurredAt) + day);
  }
  const tables = { events: "event_id", reports: "request_id" };
  let seed = false;
  for (const [table, key] of Object.entries(tables)) {
    const prior = db.prepare("SELECT * FROM cursor WHERE slot=? AND kind=?").get(slot, table);
    const tail = source.prepare("SELECT seq," + key + " AS anchor FROM " + table + " ORDER BY seq DESC LIMIT 1").get();
    const lost = prior?.seq && source.prepare("SELECT " + key + " AS anchor FROM " + table + " WHERE seq=?")
      .get(prior.seq)?.anchor !== prior.anchor;
    if (!prior || lost) {
      seed = true;
      if (lost) {
        db.prepare("UPDATE sender SET gap=1").run();
        db.prepare("DELETE FROM delayed WHERE slot=?").run(slot);
      }
    } else if (tail && Number(tail.seq) > Number(prior.seq)) {
      if (table === "reports") {
        const records = source.prepare(`SELECT r.* FROM reports r JOIN worktrees w ON r.worktree_id=w.id
          WHERE w.repo_id=? AND r.seq>? AND r.seq<=? ORDER BY r.seq`).all(b.project, prior.seq!, tail.seq!) as unknown as StoredReport[];
        for (const r of records) {
          const kind = transition(source, r);
          if (!kind) continue;
          const data: Trigger = { kind, source: r.source, occurredAt: r.reported_at };
          if (r.revision && r.task_id) {
            const value = content(r), current = taskAt(source, r.task_id);
            Object.assign(data, { taskId: identify(r.task_id), revision: r.revision,
              stage: value.stage, verification: value.verification?.status ?? "unreported" });
            if (!current || (kind === "verification_failed" ? current.verification?.status !== "failed" :
                current.stage !== value.stage) || r.source === "user") data.historyOnly = true;
          }
          add("report:" + r.seq, r.worktree_id, data);
        }
      } else {
        const events = source.prepare(`SELECT e.* FROM events e JOIN worktrees w ON w.id=e.worktree_id
          WHERE w.repo_id=? AND e.seq>? AND e.seq<=? AND e.held IS NULL AND e.parent_key IS NULL
          AND e.kind IN ('permission.requested','turn.stopped','turn.failed','turn.interrupted') ORDER BY e.seq`)
          .all(b.project, prior.seq!, tail.seq!) as unknown as Event[];
        for (const e of events) {
          if (!e.turn_ref) continue;
          if (e.kind === "turn.failed" || e.kind === "turn.interrupted") {
            add("event:" + e.event_id, e.worktree_id, { kind: e.kind === "turn.failed" ? "failed" : "interrupted",
              source: e.source, occurredAt: e.observed_at });
          } else {
            const permission = e.kind === "permission.requested";
            const cause = [e.source, e.session_key, e.turn_ref, e.kind].join("/");
            const due = Date.parse(e.observed_at) + (permission ? 10000 : 60000);
            db.prepare("INSERT OR IGNORE INTO delayed VALUES(?,?,?,?,?)").run(slot, cause, e.event_id, due, 0);
          }
        }
      }
    }
    db.prepare("INSERT OR REPLACE INTO cursor VALUES(?,?,?,?)").run(slot, table, tail?.seq ?? 0, tail?.anchor ?? "");
  }
  for (const item of db.prepare("SELECT * FROM delayed WHERE slot=? AND done=0 AND due<=?").all(slot, now)) {
    const e = source.prepare("SELECT * FROM events WHERE event_id=? AND held IS NULL").get(item.event!) as unknown as Event | undefined;
    const kind = e && delayed(source, e);
    if (e && kind && (kind !== "missing" || active.get(e.worktree_id)?.sessions.some(s => s.missingReport))) {
      add("event:" + e.event_id, e.worktree_id, { kind, source: e.source, occurredAt: new Date(Number(item.due)).toISOString() });
    }
    db.prepare("UPDATE delayed SET done=1 WHERE slot=? AND cause=?").run(slot, item.cause!);
  }
  db.prepare("DELETE FROM delayed WHERE slot=? AND due<?").run(slot, now - day);
  const stalled = new Set<string>();
  for (const r of rows) {
    if (!r.stalledSince || !r.snapshot.worktreeId || !r.progress?.task) continue;
    const key = r.snapshot.worktreeId;
    stalled.add(key);
    const old = db.prepare("SELECT since FROM stalled WHERE slot=? AND place=?").get(slot, key);
    if (old?.since === r.stalledSince) continue;
    db.prepare("INSERT OR REPLACE INTO stalled VALUES(?,?,?)").run(slot, key, r.stalledSince);
    if (!seed) add("stalled:" + key + r.stalledSince, key,
      { kind: "stalled", source: r.progress.task.source, occurredAt: new Date(now).toISOString() });
  }
  for (const item of db.prepare("SELECT place FROM stalled WHERE slot=?").all(slot)) {
    if (!stalled.has(String(item.place))) db.prepare("DELETE FROM stalled WHERE slot=? AND place=?").run(slot, item.place!);
  }
  const removed = db.prepare("DELETE FROM signal WHERE slot=? AND (expires<=? OR rowid NOT IN (SELECT rowid FROM signal WHERE slot=? ORDER BY rowid DESC LIMIT 500))")
    .run(slot, now, slot).changes;
  if (removed) db.prepare("UPDATE sender SET dropped=dropped+?").run(removed);
}

export function checkSignal(s: Signal, list: ReturnType<typeof import("./extract.ts").extract>["rows"]): Signal {
  const r = list.find(v => v.placeId === s.placeId);
  let current = !!r;
  if (s.kind === "permission") current = !!r?.activity.some(a => a.source === s.source && !a.child && a.state === "permission");
  if (s.kind === "missing") current = !!r?.missingReport;
  if (s.kind === "stalled") current = !!r?.stalled;
  if (s.kind === "decision") current = !!(r?.issues.pending || r?.issues.conflicts);
  if (s.taskId) current = r?.task?.taskId === s.taskId && (s.kind === "verification_failed" ?
    r.task.verification === "failed" : r.task.stage === s.stage);
  return current ? s : { ...s, historyOnly: true };
}
