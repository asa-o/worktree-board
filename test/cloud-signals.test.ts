import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { applyEvents, attachSessions, setQuestionHandled } from "../src/activity/store.ts";
import type { ActivityEvent } from "../src/contracts.ts";
import { openBoard } from "../src/git/database.ts";
import { applyReport } from "../src/progress/store.ts";
import { createLab } from "../src/probe/lab.ts";
import { connection } from "../src/cloud-contract/notices.ts";
import { bindings, openState, transaction } from "../src/cloud/state.ts";
import { collect } from "../src/cloud/signals.ts";
import { samples } from "./board-fixture.ts";

test("C9 通信状態の180秒境界はサーバー時刻で決める", () => {
  assert.equal(connection(null, 1), "waiting");
  for (const s of [179, 180, 599, 600]) assert.equal(connection(new Date(0).toISOString(), s * 1000),
    s === 179 ? "online" : "offline");
});

function timeline(t: TestContext, product: "claude" | "codex" = "claude") {
  const board = samples(t).confirmed();
  const item = board.rows[0]!, worktreeId = item.snapshot.worktreeId!, project = item.projectId;
  const source = openBoard(":memory:"), lab = createLab(), db = openState(lab.data, randomUUID(), true);
  t.after(() => { source.close(); db.close(); lab.close(); });
  source.prepare("INSERT INTO repositories(id,common_dir,path,name) VALUES (?,'dummy','dummy','sample')").run(project);
  source.prepare("INSERT INTO worktrees(id,repo_id,admin_dir,identity,path,generation,first_seen,last_seen) VALUES (?,?,'a','b','c',1,'d','e')").run(worktreeId, project);
  db.prepare("INSERT INTO binding(slot,project,allow,status) VALUES (?,?,'[]','active')").run(randomUUID(), project);
  const b = bindings(db)[0]!;
  const start = Date.now(), stamp = (s: number) => new Date(start + s * 1000).toISOString();
  let n = 0;
  function event(kind: ActivityEvent["kind"], at: number, child = false) {
    applyEvents(source, [{ schemaVersion: 1, kind, source: product, observedAt: stamp(at), worktreeId,
      sessionKey: child ? "session_child" : "session_demo", ...(child ? { parentKey: "session_demo" as const } : {}),
      turnRef: "turn_demo", eventId: `evt_${++n}` }]);
  }
  function tick(seconds: number) {
    attachSessions(source, board.rows, start + seconds * 1000);
    transaction(db, () => collect(db, source, board, b, start + seconds * 1000));
    return db.prepare("SELECT payload FROM signal ORDER BY rowid").all().map(r => JSON.parse(String(r.payload)));
  }
  let task: string | undefined, revision = 0;
  function report(stage: string, verification: string, at: number, defer = false) {
    const head = "a".repeat(40);
    const value = applyReport(source, product, { requestId: "req_" + ++n, ...(!task ? { create: true } : { taskId: task }),
      expectedRevision: revision, turnRef: "turn_demo", worktreeId, head, title: "架空の作業", stage,
      verification: { status: verification }, ...(defer && { defer: true }) }, stamp(at), head);
    if (value.status === "accepted") { task = value.taskId; revision++; }
  }
  event("turn.started", -1);
  tick(0);
  function candidate(at: number, title: string) {
    const head = "a".repeat(40);
    const value = applyReport(source, product, { requestId: "req_" + ++n, create: true, expectedRevision: 0,
      turnRef: "turn_demo", worktreeId, head, title, stage: "testing" }, stamp(at), head);
    assert.equal(value.reason, "occupied");
  }
  return { event, tick, report, candidate, handle: () => setQuestionHandled(source, worktreeId, item.sessions[0]!.questionId!, true) };
}

test("C10 主作業と衝突した同じ新規報告は、巡回をまたいでも判断待ちを一度だけ通知する", t => {
  const { tick, report, candidate } = timeline(t);
  report("implementing", "not_run", 1);
  candidate(2, "検索候補");
  candidate(3, "検索候補");
  assert.deepEqual(tick(4).map(s => s.kind), ["decision"]);
  candidate(5, "検索候補");
  candidate(6, "検索候補");
  assert.deepEqual(tick(7).map(s => s.kind), ["decision"]);
  candidate(8, "絞り込み");
  assert.deepEqual(tick(9).map(s => s.kind), ["decision", "decision"]);
});

test("C10 子の終了・単体の失敗・逆順は通知せず、10秒の承認待ちだけを残す", t => {
  const { event, tick } = timeline(t);
  event("turn.stopped", 0, true);
  event("tool.failed", 1);
  event("permission.requested", 2);
  event("permission.requested", 3);
  event("turn.stopped", 1);
  assert.deepEqual(tick(11), []);
  assert.deepEqual(tick(12).map(s => s.kind), ["permission"]);
  assert.deepEqual(tick(62).map(s => s.kind), ["permission"]);
});
test("C10 一度進行した後の承認待ちを同一ターンの古い照会で通知しない", t => {
  const { event, tick } = timeline(t, "codex");
  event("permission.requested", 1);
  event("tool.used", 2);
  event("permission.requested", 7);
  assert.deepEqual(tick(11), []);
  assert.deepEqual(tick(16), []);
  assert.deepEqual(tick(17).map(s => s.kind), ["permission"]);
  event("tool.used", 18);
  event("permission.requested", 20);
  event("tool.used", 21);
  assert.equal(tick(31).length, 1);
});

test("C10 59秒後に届いた報告を優先し、同じ版で重複させない", t => {
  const { event, tick, report } = timeline(t);
  event("turn.stopped", 0);
  assert.deepEqual(tick(59), []);
  report("awaiting_review", "partial", 59);
  assert.deepEqual(tick(60).map(s => s.kind), ["awaiting_review"]);
  assert.deepEqual(tick(61).map(s => s.kind), ["awaiting_review"]);
});
test("C10 60秒未報告と後着の完了を別々に残す", t => {
  const { event, tick, report } = timeline(t);
  event("turn.stopped", 0);
  assert.deepEqual(tick(60).map(s => s.kind), ["missing"]);
  report("done", "partial", 61);
  assert.deepEqual(tick(62).map(s => s.kind), ["missing", "done"]);
});
test("C10 操作待ちの直後にセッションを終了しても報告の有無を判定する", t => {
  const { event, tick, handle } = timeline(t, "codex");
  event("turn.action", 0);
  event("session.ended", 1);
  assert.deepEqual(tick(59), []);
  assert.ok(handle());
  assert.deepEqual(tick(60).map(s => s.kind), ["missing"]);
});
test("C10 回答待ちでも60秒の猶予と報告の有無を従来どおり判定する", t => {
  const missing = timeline(t);
  missing.event("turn.question", 0);
  assert.deepEqual(missing.tick(59), []);
  assert.ok(missing.handle());
  assert.deepEqual(missing.tick(60).map(s => s.kind), ["missing"]);
  const reported = timeline(t);
  reported.event("turn.question", 0);
  reported.report("designing", "not_run", 30);
  assert.deepEqual(reported.tick(60).map(s => s.kind), ["stopped"]);
});

test("C10 失敗直後の成功は履歴だけ、未採用の完了は判断待ち", t => {
  const { tick, report } = timeline(t);
  report("awaiting_review", "failed", 1);
  report("testing", "passed", 2);
  report("done", "passed", 3, true);
  const list = tick(4);
  assert.deepEqual(list.map(s => s.kind), ["verification_failed", "decision"]);
  assert.ok(list[0].historyOnly);
});
