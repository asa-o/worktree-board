import { decodeWire } from "../src/cloud-contract/progress.ts";
import { eventBatch } from "../src/cloud/timeline.ts";
import { postpone } from "../src/cloud/queue.ts";
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { boardVersion, openBoard } from "../src/git/database.ts";
import { randomUUID } from "node:crypto";
import { createLab } from "../src/probe/lab.ts";
import { samples } from "./board-fixture.ts";
import { bindings, openState, setSharing, transaction } from "../src/cloud/state.ts";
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
test("共有オフと旧版移行では再送と通知を止め、再開時に元の許可を再照合する", t => {
  const f = setup(t);
  f.current().prepare("INSERT INTO view_grant VALUES(?,?)").run(f.slot, JSON.stringify({
    slotId: f.slot, fields: [], options: ["detail", "timeline"], rows: 26, omitted: 0,
  }));
  const first = f.send()!;
  const body = JSON.parse(first.body);
  f.ack(first);
  assert.ok(eventBatch(f.current(), body.deviceId));
  const old = f.send(300000)!;
  f.current().exec("PRAGMA user_version=0");
  f.restart();
  assert.equal(bindings(f.current())[0]?.status, "paused");
  assert.equal(f.send(10000), undefined);
  assert.equal(eventBatch(f.current(), body.deviceId), undefined);
  f.ack(old);
  assert.equal(f.send(600000), undefined);
  const switchTo = (on: boolean) => transaction(f.current(), () => setSharing(f.current(), on));
  switchTo(true);
  const check = f.send()!;
  assert.equal(JSON.parse(check.body).kind, "pulse");
  switchTo(false);
  f.ack(check);
  f.restart();
  assert.equal(f.send(), undefined);
  switchTo(true);
  f.ack(f.send()!);
  const latest = f.send()!;
  assert.equal(JSON.parse(latest.body).rows[0].placeId, body.rows[0].placeId);
  assert.deepEqual(JSON.parse(latest.body).signals, []);
  f.ack(latest);
  assert.deepEqual(eventBatch(f.current(), body.deviceId)?.items.slice(0, 2).map(e => e.kind), ["gap", "initial"]);
  switchTo(false);
  f.board.projects[0]!.monitoring = false;
  assert.equal(JSON.parse(f.send()!.body).kind, "retire");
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

test("C21・C22・C32 v2 の詳細と送信位置を別 DB に保存し、未対応のときは保留", t => {
  const f = setup(t);
  f.current().prepare("INSERT INTO view_grant VALUES(?,?)").run(f.slot, JSON.stringify({
    slotId: f.slot, fields: [], options: ["detail", "timeline"], rows: 26, omitted: 0,
  }));
  const item = f.send()!;
  const p = decodeWire(Buffer.from(item.body));
  assert.ok(p && p.v === 2 && p.details && p.details.length === p.rows.length);
  assert.equal(p.signals.length, 0);
  f.ack(item);
  const batch = eventBatch(f.current(), p.deviceId)!;
  assert.ok(batch.items.every(m => m.kind === "initial"));
  f.restart();
  assert.deepEqual(eventBatch(f.current(), p.deviceId), batch);
  f.current().exec("DELETE FROM milestones");
  const r = f.board.rows.find(r => r.projectId === f.project)!;
  r.sessions = [{ source: "codex", parent: null, state: "running", awaitingReply: true,
    at: new Date().toISOString(), key: "架空の非公開キー", missingReport: false }];
  const next = f.send(11000)!;
  const changed = eventBatch(f.current(), p.deviceId)!;
  assert.equal(changed.items.length, 1);
  assert.equal(changed.items[0]?.kind, "activity");
  assert.equal(changed.items[0]?.detail?.wait, "codex");
  assert.doesNotMatch(next.body + JSON.stringify(changed), /非公開|session_|wt_|repo_|task_|path|subject/);
  postpone(f.current(), next, Date.now() + 11000);
  assert.equal(f.send(5000), undefined);
  f.restart();
  const resume = f.send(61000)!;
  assert.equal(JSON.parse(resume.body).kind, "pulse");
  f.ack(resume);
  assert.equal(JSON.parse(f.send()!.body).v, 2);
  assert.equal(f.source.prepare("PRAGMA user_version").get()!.user_version, boardVersion);
  f.board.projects[0]!.monitoring = false;
  assert.equal(JSON.parse(f.send()!.body).kind, "retire");
  assert.equal(f.current().prepare("SELECT count(*) AS n FROM milestones").get()!.n, 0);
});

test("C22・C26 先頭の時系列が再試行待ちでも別枠の履歴を送れ、復帰時は同じ順序で再送する", t => {
  const f = setup(t), next = randomUUID();
  const db = f.current();
  db.prepare("INSERT INTO binding(slot,project,allow,status,paired) VALUES(?,?,'[]','active',1)").run(next, f.board.projects[1]!.id);
  for (const slotId of [f.slot, next]) {
    db.prepare("INSERT INTO view_grant VALUES(?,?)").run(slotId, JSON.stringify({
      slotId, fields: [], options: ["timeline"], rows: 26, omitted: 0,
    }));
  }
  const item = f.send()!;
  const { deviceId } = JSON.parse(item.body);
  f.ack(item);
  f.ack(f.send()!);
  const first = eventBatch(db, deviceId)!;
  assert.ok(first.items.length > 0);
  const other = eventBatch(db, deviceId, [first.slotId])!;
  assert.notEqual(other.slotId, first.slotId);
  assert.ok(other.items.length > 0);
  assert.equal(eventBatch(db, deviceId, [first.slotId, other.slotId]), undefined);
  assert.deepEqual(eventBatch(db, deviceId), first);
});

test("C22 観測済みの枠で時系列の読み取り位置を失ったら欠落と現在値を一度だけ送る", t => {
  const f = setup(t);
  f.current().prepare("INSERT INTO view_grant VALUES(?,?)").run(f.slot, JSON.stringify({
    slotId: f.slot, fields: [], options: ["timeline"], rows: 26, omitted: 0,
  }));
  const item = f.send()!;
  f.ack(item);
  const { deviceId } = JSON.parse(item.body);
  const initial = eventBatch(f.current(), deviceId)!.items[0]!;
  assert.equal(initial.kind, "initial");
  f.current().exec("DELETE FROM milestones; DELETE FROM cursor WHERE kind='timeline'");
  f.restart();
  f.send(11000);
  const values = eventBatch(f.current(), deviceId)!.items.filter(m => m.placeId === initial.placeId);
  assert.deepEqual(values.map(m => m.kind), ["gap", "initial"]);
  assert.ok(values[0]!.order > initial.order);
  f.current().exec("DELETE FROM milestones");
  f.send(11000);
  assert.equal(eventBatch(f.current(), deviceId), undefined);
});
