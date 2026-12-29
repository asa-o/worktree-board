import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { openBoard } from "../src/git/database.ts";
import { randomUUID } from "node:crypto";
import { createLab } from "../src/probe/lab.ts";
import { samples } from "./board-fixture.ts";
import { bindings, openState } from "../src/cloud/state.ts";
import { acknowledge, prepare, reject } from "../src/cloud/queue.ts";
import { retryDelay } from "../src/cloud/sender.ts";

function setup(t: TestContext) {
  const lab = createLab(), device = randomUUID(), slot = randomUUID();
  const board = samples(t).confirmed();
  const source = openBoard(":memory:");
  source.exec("INSERT INTO scans VALUES (42,'first','now','test',0)");
  let db = openState(lab.data, device, true);
  const project = board.projects[0]!.id;
  db.prepare("INSERT INTO binding(slot,project,allow,status,paired) VALUES(?,?,'[]','active',1)").run(slot, project);
  let now = Date.now();
  t.after(() => { db.close(); source.close(); lab.close(); });
  return {
    board, source, slot, project, current: () => db,
    restart() { db.close(); db = openState(lab.data, device, false); },
    send(ms = 0) { now += ms; return prepare(db, source, board, now); },
    ack(item: NonNullable<ReturnType<typeof prepare>>) {
      acknowledge(db, source, item, { receivedAt: new Date(now).toISOString(), acceptedSeq: item.seq, duplicate: false }, now);
    },
  };
}
test("C1・C3 初回は共有枠の許可を死活だけで確認し、受領後に一覧を送る", t => {
  const f = setup(t);
  f.current().exec("UPDATE binding SET paired=0");
  const verify = f.send()!;
  assert.equal(JSON.parse(verify.body).kind, "pulse");
  assert.doesNotMatch(verify.body, /rows|git|activity|task/);
  f.ack(verify);
  assert.equal(JSON.parse(f.send()!.body).kind, "replace");
});
test("C5・C6 応答紛失、再起動、時刻だけの更新、5分再送と DB 巻き戻り", t => {
  const f = setup(t);
  const first = f.send()!;
  assert.equal(JSON.parse(first.body).rows.length, 26);
  assert.doesNotMatch(first.body, /session_|repo_|wt_|task_|subject|path/);
  f.restart();
  assert.deepEqual({ ...f.send() }, first);
  f.ack(first);
  f.board.rows[0]!.snapshot.observedAt = new Date().toISOString();
  assert.equal(f.send(10000), undefined);
  const pulse = f.send(50000)!;
  assert.equal(JSON.parse(pulse.body).kind, "pulse");
  f.ack(pulse);
  const next = f.send(240000)!;
  assert.equal(JSON.parse(next.body).kind, "replace");
  f.source.exec("UPDATE scans SET scan_id='restored'");
  assert.equal(f.send(), undefined);
  assert.equal(bindings(f.current())[0]!.status, "blocked");
});
test("C6 異常な行数、部分取得、429、同期 DB の失敗を分離", t => {
  const f = setup(t);
  const row = f.board.rows.find(r => r.projectId === f.project)!;
  const before = f.board.rows;
  f.board.rows = Array.from({ length: 201 }, () => ({ ...row, snapshot: { ...row.snapshot, worktreeId: `wt_${randomUUID()}` as const } }));
  const pulse = f.send()!;
  assert.equal(JSON.parse(pulse.body).health[f.slot], "oversized");
  f.ack(pulse);
  f.board.rows = before;
  row.snapshot.worktreeId = null;
  assert.equal(JSON.parse(f.send(60000)!.body).health[f.slot], "partial");
  assert.equal(retryDelay(0, "120", 0), 120000);
  assert.equal(retryDelay(0, null, 0, () => 0), 5000);
  assert.equal(retryDelay(15, null, 0), 300000);
  f.current().exec("PRAGMA query_only=1");
  assert.throws(() => f.send(60001));
  assert.equal(f.source.prepare("SELECT seq FROM scans").get()!.seq, 42);
});
test("C7 通信途絶中に監視停止すると未送信本文を消し解除だけを再送", t => {
  const f = setup(t);
  const old = f.send()!;
  f.board.projects[0]!.monitoring = false;
  const retire = f.send()!;
  assert.ok(old.seq < retire.seq);
  assert.equal(JSON.parse(retire.body).kind, "retire");
  assert.equal(f.current().prepare("SELECT count(*) AS n FROM aliases").get()!.n, 0);
  f.restart();
  assert.equal(f.send()!.body, retire.body);
  f.ack(old);
  assert.equal(f.send()!.body, retire.body);
  f.ack(retire);
  assert.equal(f.send(), undefined);
});
test("C6 不正な枠を保留して別枠を続ける", t => {
  const f = setup(t);
  const next = randomUUID();
  f.current().prepare("INSERT INTO binding(slot,project,allow,status,paired) VALUES(?,?,'[]','active',1)").run(next, f.board.projects[1]!.id);
  reject(f.current(), f.send()!, 400);
  assert.equal(f.send()!.slot, next);
});

test("C6 対応表喪失時は再送を中止。拒否された解除を繰り返さない", t => {
  const f = setup(t);
  assert.ok(f.send());
  f.current().exec("DELETE FROM aliases");
  assert.equal(f.send(), undefined);
  assert.equal(bindings(f.current())[0]!.status, "blocked");
  f.board.projects[0]!.monitoring = false;
  const item = f.send()!;
  assert.equal(JSON.parse(item.body).kind, "retire");
  reject(f.current(), item, 403);
  assert.equal(f.send(), undefined);
});
