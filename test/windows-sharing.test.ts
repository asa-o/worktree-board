import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { test, type TestContext } from "node:test";
import { applyEvents, attachSessions } from "../src/activity/store.ts";
import type { ActivityEvent } from "../src/contracts.ts";
import { openBoard } from "../src/git/database.ts";
import { applyReport } from "../src/progress/store.ts";
import { standard } from "../src/cloud-contract/automatic.ts";
import { decodeSnapshot, type Access } from "../src/cloud-contract/windows.ts";
import { windowsDeviceName } from "../src/windows/enrollment.ts";
import { deliver, localProjection, openOutbox, pause, prepare, select, type Selection } from "../src/windows/sharing.ts";
import { createLab } from "../src/probe/lab.ts";
import { samples } from "./board-fixture.ts";

test("PC の初期表示名には取得できた有効なデバイス名だけを使う", t => {
  const host = t.mock.method(os, "hostname", () => "  Sample-Desk  ");
  assert.equal(windowsDeviceName(), "Sample-Desk");
  for (const invalid of ["", "   ", "a".repeat(41), "D:/架空", "user@example.invalid"]) {
    host.mock.mockImplementation(() => invalid);
    assert.equal(windowsDeviceName(), undefined);
  }
  host.mock.mockImplementation(() => { throw new Error(); });
  assert.equal(windowsDeviceName(), undefined);
});

function fixture(t: TestContext) {
  const lab = createLab();
  let db = openOutbox(lab.data);
  t.after(() => { db.close(); lab.close(); });
  const target = { boardId: randomUUID(), pc: randomUUID(), generation: 1 };
  const slot = randomUUID(), { fields, options } = standard(slot, ["text", "history"]);
  const grant: Access = { ...target, slot, epoch: 1, fields, options };
  const board = samples(t).confirmed(), item = board.projects[0]!, project = item.id;
  const config: Selection = { enabled: false, target,
    slots: [{ grant, stamp: "first", project }] };
  const choose = () => select(board, config, project, "first");
  const state = () => db.prepare("SELECT * FROM stream").get()!;
  const now = Date.now();
  return { board, item, project, config, grant, choose, state, now, db: () => db,
    prepare: () => prepare(db, board, project, grant, now),
    restart() { db.close(); db = openOutbox(lab.data); } };
}

function timeline(t: TestContext) {
  const f = fixture(t);
  f.config.enabled = true;
  const { board, project, grant } = f;
  const worktreeId = board.rows.find(r => r.projectId === project)!.snapshot.worktreeId!;
  const source = openBoard(":memory:");
  t.after(() => source.close());
  source.prepare("INSERT INTO repositories(id,common_dir,path,name) VALUES (?,'dummy','dummy','sample')").run(project);
  source.prepare("INSERT INTO worktrees(id,repo_id,admin_dir,identity,path,generation,first_seen,last_seen) VALUES (?,?,'a','b','c',1,'d','e')").run(worktreeId, project);
  const time = (s: number) => new Date(f.now + 1000 * s).toISOString();
  let count = 0;
  function event(kind: ActivityEvent["kind"], at: number) {
    applyEvents(source, [{ schemaVersion: 1, kind, source: "codex", observedAt: time(at), worktreeId,
      sessionKey: "session_demo", turnRef: "turn_demo", eventId: `evt_${++count}` }]);
  }
  const packet = () => decodeSnapshot(f.state().body as Uint8Array, grant)!;
  function tick(seconds: number) {
    const now = f.now + seconds * 1000;
    attachSessions(source, board.rows, now);
    assert.equal(typeof prepare(f.db(), board, project, grant, now, source), "object");
    return packet().signals ?? [];
  }
  async function ack() {
    const transport = {
      async read() { return { generation: 1, digest: String(f.state().digest), status: "accepted" }; },
      async create() { assert.fail(); },
    };
    assert.equal(await deliver(f.db(), transport, grant, f.choose, f.now), "確定");
  }
  event("turn.started", -1);
  return { f, source, worktreeId, time, event, tick, ack, packet };
}

test("T14 承認の10秒、再起動後の受領、共有の停止と再開で候補を分離する", async t => {
  const { f, event, tick, ack, packet } = timeline(t);
  event("permission.requested", 0);
  assert.deepEqual(tick(1), []);
  await ack();
  event("tool.used", 2);
  event("permission.requested", 3);
  event("tool.used", 5);
  event("permission.requested", 6);
  assert.deepEqual(tick(15), []);
  await ack();
  const list = tick(16);
  assert.deepEqual(list.map(s => s.kind), ["permission"]);
  assert.equal(list[0]!.placeId, packet().rows[0]!.placeId);
  assert.equal(list[0]!.historyOnly, undefined);
  assert.doesNotMatch(JSON.stringify(list), /turn_|session_|wt_|evt_|req_/);
  f.restart();
  assert.deepEqual(packet().signals, list);
  await ack();
  assert.deepEqual(tick(17), []);
  await ack();
  event("turn.failed", 18);
  assert.deepEqual(tick(19).map(s => s.kind), ["failed"]);
  pause(f.db(), f.grant);
  event("turn.failed", 20);
  assert.deepEqual(tick(21), []);
  await ack();
  assert.deepEqual(tick(22), []);
});

test("T14 60秒内の失敗と成功は失敗の履歴だけを残し、報告のない完了候補は拒否する", async t => {
  const { f, source, worktreeId, time, event, tick, ack, packet } = timeline(t);
  assert.deepEqual(tick(0), []);
  await ack();
  event("turn.stopped", 1);
  assert.deepEqual(tick(59), []);
  await ack();
  const head = "a".repeat(40);
  const base = { turnRef: "turn_demo", worktreeId, head, title: "架空の作業", stage: "testing" };
  const task = applyReport(source, "codex", { ...base, create: true, requestId: "req_1", expectedRevision: 0,
    verification: { status: "failed" } }, time(59), head);
  assert.equal(task.status, "accepted");
  assert.equal(applyReport(source, "codex", { ...base, taskId: task.taskId, requestId: "req_2", expectedRevision: 1,
    verification: { status: "passed" } }, time(60), head).status, "accepted");
  const list = tick(61);
  assert.deepEqual(list.map(s => s.kind), ["verification_failed"]);
  assert.ok(list[0]!.historyOnly);
  assert.notEqual(list[0]!.taskId, task.taskId);
  const decode = (signals: unknown[]) => decodeSnapshot(Buffer.from(JSON.stringify({ ...packet(), signals })), f.grant);
  assert.equal(decode([list[0], list[0]]), null);
  assert.equal(decode([{ ...list[0], kind: "done" }]), null);
  assert.equal(decode([{ ...list[0], title: "未許可" }]), null);
  assert.equal(decode([{ ...list[0], taskId: undefined, stage: undefined, revision: undefined, verification: undefined }]), null);
  await ack();
  assert.deepEqual(tick(62), []);
});

test("T12 手元の行も送信時と同じ別 ID と許可項目に限定し、停止・許可世代違いを区別する", t => {
  const f = fixture(t);
  const { config, grant, board } = f;
  config.enabled = true;
  const read = () => localProjection(f.db(), board, config, grant, "first");
  assert.equal(read(), undefined);
  assert.equal(typeof f.prepare(), "object");
  const body = decodeSnapshot(f.state().body as Uint8Array, grant)!;
  assert.deepEqual(read(), { rows: body.rows, details: body.details });
  assert.equal(localProjection(f.db(), board, config, { ...grant, epoch: 2 }, "first"), undefined);
  assert.equal(localProjection(f.db(), board, config, { ...grant, fields: [] }, "first"), undefined);
  assert.equal(localProjection(f.db(), board, config, grant, "changed"), "paused");
  config.enabled = false;
  assert.equal(read(), "paused");
});

test("T10 旧版の除外を引き継がず、監視中かつ全項目の許可が一致する接続先だけに送る", t => {
  const f = fixture(t);
  const { config, grant, choose, item, board, project } = f;
  assert.equal(choose(), "停止");
  config.enabled = true;
  assert.deepEqual(choose(), grant);
  item.localOnly = true;
  assert.deepEqual(choose(), grant);
  item.monitoring = false;
  assert.equal(choose(), "停止");
  item.monitoring = true;
  assert.equal(select(board, config, project, "changed"), "接続先の確認");
  assert.equal(select(board, config, project, null), "接続先の確認");
  config.target.generation++;
  assert.equal(choose(), "登録の確認");
  config.target.generation--;
  const { fields, options } = grant;
  grant.fields = standard(grant.slot).fields;
  assert.equal(choose(), "許可の確認");
  grant.fields = fields;
  grant.options = standard(grant.slot).options;
  assert.equal(choose(), "許可の確認");
  grant.options = options;
  assert.deepEqual(choose(), grant);
  const extra = () => ({ ...config.slots.at(-1)!, project: randomUUID(), grant: { ...grant, slot: randomUUID() } });
  config.slots.unshift(...Array.from({ length: 15 }, extra));
  assert.deepEqual(choose(), grant);
  config.slots.unshift(extra());
  assert.equal(choose(), "登録上限");
});

test("T10 次の作業、確認結果、残りの作業を同じ一覧で送る", t => {
  const f = fixture(t);
  const board = samples(t, true).confirmed();
  const project = board.rows.find(r => r.progress?.task?.verification?.remaining)!.projectId;
  assert.equal(typeof prepare(f.db(), board, project, f.grant, f.now), "object");
  const packet = decodeSnapshot(f.state().body as Uint8Array, f.grant)!;
  const text = packet.rows.find(r => r.text?.title === "本棚の並び順を記憶")!.text!;
  assert.equal(text.next, "並び替えの競合を解消し、保存した順序で開くか確認する");
  assert.equal(text.checked, "並べ替えの単体試験 12件が成功");
  assert.equal(text.remaining, "端末を再起動した後の表示順");
});

test("T10 機密を含む欄と非共有項目を除き、古い許可と不明な追加項目を再検査で拒否する", t => {
  const f = fixture(t);
  const row = f.board.rows.find(r => r.projectId === f.project)!;
  row.snapshot.branch = "token=sample-only";
  row.snapshot.subject = "件名は共有しない";
  row.snapshot.path = "D:/private/sample";
  const result = f.prepare();
  assert.ok(typeof result === "object" && result.omitted > 0);
  const bytes = f.state().body as Uint8Array;
  assert.doesNotMatch(Buffer.from(bytes).toString(), /token=|private|件名は共有しない|session_|repo_|wt_|task_|"path":|"email":/);
  const data = decodeSnapshot(bytes, f.grant)!;
  assert.equal(data.rows.length, 26);
  assert.equal(data.details?.length, data.rows.length);
  assert.equal(decodeSnapshot(bytes, { ...f.grant, epoch: 2 }), null);
  assert.equal(decodeSnapshot(bytes, { ...f.grant, fields: [] }), null);
  assert.equal(decodeSnapshot(bytes, { ...f.grant, options: [] }), null);
  assert.equal(decodeSnapshot(Buffer.from(JSON.stringify({ ...data, raw: "非共有" })), f.grant), null);
  assert.equal(decodeSnapshot(Uint8Array.of(255), f.grant), null);
  pause(f.db(), f.grant);
  f.grant.options = [];
  assert.equal(f.prepare(), "許可の確認");
  f.grant.epoch++;
  f.grant.fields = [];
  assert.ok(typeof f.prepare() === "object");
  const next = f.db().prepare("SELECT body FROM stream WHERE body IS NOT NULL").get()!.body as Uint8Array;
  const reduced = decodeSnapshot(next, f.grant)!;
  assert.equal(reduced.details, null);
  assert.ok(reduced.rows.every(r => !r.text));
  assert.notEqual(reduced.rows[0]!.placeId, data.rows[0]!.placeId);
});

test("T11 応答喪失と再起動後も本文を保持し、同じ通番を再利用せず正しい受領だけを反映する", async t => {
  const f = fixture(t);
  f.config.enabled = true;
  assert.ok(typeof f.prepare() === "object");
  const { digest, body } = f.state();
  const written: string[] = [];
  let confirmed = false;
  const transport = {
    async read() { return confirmed ? { generation: 1, digest: String(digest), status: "accepted" } : null; },
    async create(id: string) {
      written.push(id);
      if (written.length === 1) throw new Error("応答喪失");
      throw Object.assign(new Error(), { code: "permission-denied" });
    },
  };
  const send = (ms: number) => deliver(f.db(), transport, f.grant, f.choose, f.now + ms);
  assert.equal(await send(0), "再試行待ち");
  f.restart();
  assert.equal(f.prepare(), "受領待ち");
  assert.deepEqual(f.state().body, body);
  assert.equal(await send(4999), "再試行待ち");
  assert.equal(await send(5000), "要確認");
  assert.deepEqual(written, [written[0], written[0]]);
  assert.equal(await send(15000), "要確認");
  confirmed = true;
  assert.equal(await send(35000), "確定");
  assert.equal(written.length, 2);
  assert.equal(f.state().body, null);
  assert.ok(typeof f.prepare() === "object");
  assert.equal(f.state().seq, 2);
  assert.equal(await send(60000), "要確認");
  assert.ok(f.state().body);
});

test("T11 受領確認中の停止、旧世代の応答と送信待ちの破損を検出する", async t => {
  const f = fixture(t);
  f.config.enabled = true;
  f.prepare();
  let writes = 0;
  const transport = { async read() { pause(f.db(), f.grant); return null; }, async create() { writes++; } };
  assert.equal(await deliver(f.db(), transport, f.grant, f.choose, f.now), "停止");
  assert.equal(f.state().body, null);
  f.prepare();
  const old = { ...transport, async read() {
    return { generation: 0, digest: String(f.state().digest), status: "accepted" };
  } };
  assert.equal(await deliver(f.db(), old, f.grant, f.choose, f.now), "要確認");
  assert.ok(f.state().body);
  f.db().exec("UPDATE stream SET held=0,body=X'00',retry=0");
  assert.equal(await deliver(f.db(), transport, f.grant, f.choose, f.now), "要確認");
  assert.equal(writes, 0);
});

test("T10 200行超過で切り捨てず、別枠の送信待ちと場所の世代を分離する", t => {
  const f = fixture(t);
  const first = f.board.rows.find(r => r.projectId === f.project)!;
  const saved = f.board.rows;
  f.board.rows = Array.from({ length: 201 }, () => first);
  assert.equal(f.prepare(), "上限超過");
  assert.equal(f.state(), undefined);
  f.board.rows = saved;
  assert.ok(typeof f.prepare() === "object");
  const before = decodeSnapshot(f.state().body as Uint8Array, f.grant)!;
  const second = { ...f.grant, slot: randomUUID() };
  const other = f.board.projects[1]!.id;
  assert.ok(typeof prepare(f.db(), f.board, other, second, f.now) === "object");
  pause(f.db(), f.grant);
  const remaining = f.db().prepare("SELECT body FROM stream WHERE body IS NOT NULL").get()!.body as Uint8Array;
  assert.ok(decodeSnapshot(remaining, second));
  first.snapshot.generation = first.snapshot.generation! + 1;
  assert.ok(typeof f.prepare() === "object");
  const changed = f.db().prepare("SELECT body FROM stream WHERE seq=2").get()!.body as Uint8Array;
  const after = decodeSnapshot(changed, f.grant)!;
  assert.notEqual(after.rows[0]?.placeId, before.rows[0]?.placeId);
  assert.equal(after.rows[1]?.placeId, before.rows[1]?.placeId);
});
