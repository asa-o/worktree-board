import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import os from "node:os";
import { test, type TestContext } from "node:test";
import { applyEvents, attachSessions } from "../src/activity/store.ts";
import type { ActivityEvent } from "../src/contracts.ts";
import { openBoard } from "../src/git/database.ts";
import { applyReport } from "../src/progress/store.ts";
import { standard } from "../src/cloud-contract/automatic.ts";
import { sharedNotice } from "../src/cloud-contract/reader.ts";
import { decodeSnapshot, type Access } from "../src/cloud-contract/windows.ts";
import { endpoint } from "../src/windows/connection.ts";
import { windowsDeviceName } from "../src/windows/enrollment.ts";
import { journal } from "../src/windows/journal.ts";
import { sender } from "../src/windows/sender.ts";
import { origin } from "../src/cloud/origin.ts";
import { consume, openOutbox, pause, prepare, select, type Selection } from "../src/windows/sharing.ts";
import { samples } from "./board-fixture.ts";

test("接続先は LAN・VPN の IPv4 と明示したポートに制限し、名前解決や全待受を許可しない", () => {
  const item = { local: "192.168.1.10", remote: "192.168.1.20", role: "listen", port: 47821 };
  for (const ip of ["10.0.1.2", "172.16.0.1", "172.31.100.4", "100.64.1.1", "100.127.2.3"]) {
    assert.ok(endpoint.safeParse({ ...item, remote: ip }).success);
  }
  for (const ip of ["0.0.0.0", "example.invalid", "192.168.1.254:443", "172.32.0.1", "100.128.1.1",
    "203.0.113.1", "127.0.0.1", "192.168.001.1", "fe80::1", "169.254.1.2", "::"]) {
    assert.ok(!endpoint.safeParse({ ...item, remote: ip }).success);
    assert.ok(!endpoint.safeParse({ ...item, local: ip }).success);
  }
  for (const patch of [{ remote: item.local }, { port: 443 }, { port: 65536 }, { relay: true }]) {
    assert.ok(!endpoint.safeParse({ ...item, ...patch }).success);
  }
});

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
  const db = openOutbox();
  t.after(() => { db.close(); });
  const target = { boardId: randomUUID(), pc: randomUUID(), generation: 1 };
  const slot = randomUUID(), { fields, options } = standard(slot);
  const grant: Access = { ...target, slot, epoch: 1, fields, options };
  const board = samples(t).confirmed(), item = board.projects[0]!, project = item.id;
  const config: Selection = { enabled: false, target, extra: [], slots: [{ grant, stamp: "first", project }] };
  const choose = () => select(board, config, project, "first");
  const state = () => db.prepare("SELECT * FROM stream").get()!;
  const now = Date.now();
  return { board, item, project, config, grant, choose, state, now, db: () => db,
    prepare: () => prepare(db, board, project, grant, now),
  };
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
    consume(f.db(), packet());
  }
  event("turn.started", -1);
  return { f, source, worktreeId, time, event, tick, ack, packet };
}

test("送信元の時系列に欠落を示し、同じ通知候補を複数回記録しない", async t => {
  const { f, event, tick, ack, packet } = timeline(t);
  const log = journal();
  tick(0);
  const place = packet().rows[0]!.placeId;
  log.update(packet(), f.now);
  assert.equal(log.head(), null);
  await ack();
  event("turn.failed", 1);
  tick(2);
  const failure = packet();
  log.missing();
  log.update(failure, f.now + 2000);
  log.update(failure, f.now + 2000);
  assert.equal(log.events(place, null).items[0]?.kind, "gap");
  const notices = log.notices(null);
  assert.equal(notices.items.length, 1);
  const notice = sharedNotice.parse(notices.items[0]);
  assert.equal(notice.signal.kind, "failed");
  assert.equal(log.head()?.id, notice.id);
  assert.throws(() => log.events(place, randomUUID()));
  log.update({ ...failure, signals: [] }, f.now + 15 * 86400000);
  assert.equal(log.head(), null);
});

test("Git 履歴だけ取得できない場合も一覧を共有し、監視停止で公開を取り消す", async t => {
  const { f, source } = timeline(t);
  const key = Buffer.alloc(32);
  const git = async () => "";
  const { stamp } = await origin(git, f.item, key, 1);
  const failed = async () => { throw new Error("履歴を取得できません"); };
  const messages: string[] = [];
  const publish = sender(source, { confirmed: () => f.board, historyVersions: failed, commits: failed, worktreeCommits: failed },
    git, f.grant.pc, f.grant.boardId, key, { history: true, text: false,
      projects: [{ slot: f.grant.slot, project: f.project, name: "旅の手帳", stamp }] },
    () => ({ send(m) { messages.push(m.kind === "catalog" ? "目録" + m.slots.length : m.kind); }, read: failed }));
  t.after(() => publish.stop());
  await publish.tick();
  assert.deepEqual(messages, ["目録1", "snapshot"]);
  assert.match(publish.reports()[0]!, /Git 履歴は取得保留/);
  f.item.monitoring = false;
  publish.change();
  assert.equal(messages.at(-1), "目録0");
});

test("履歴の準備中に再取得が割り込んでも未反映の通知を次の一覧に残す", async t => {
  const { f, event, tick, ack, packet } = timeline(t);
  tick(0);
  await ack();
  event("turn.failed", 1);
  const signals = tick(2);
  assert.equal(signals.length, 1);
  consume(f.db(), packet(), false);
  assert.deepEqual(tick(3), signals);
  await ack();
  assert.deepEqual(tick(4), []);
});

test("T14 承認の10秒、候補の取り込み、共有の停止と再開で候補を分離する", async t => {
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

test("T10 オフ・除外・接続先の変更を優先し、共有相手の許可を照合する", t => {
  const f = fixture(t);
  const { config, grant, choose, item, board, project } = f;
  assert.equal(choose(), "停止");
  config.enabled = true;
  assert.deepEqual(choose(), grant);
  item.monitoring = false;
  assert.equal(choose(), "停止");
  item.monitoring = true;
  item.localOnly = true;
  assert.equal(choose(), "停止");
  item.localOnly = false;
  assert.equal(select(board, config, project, "changed"), "接続先の確認");
  assert.equal(select(board, config, project, null), "接続先の確認");
  config.target.generation++;
  assert.equal(choose(), "登録の確認");
  config.target.generation--;
  config.extra = ["text"];
  assert.equal(choose(), "許可の確認");
  grant.epoch++;
  grant.fields = standard(grant.slot, config.extra).fields;
  assert.deepEqual(choose(), grant);
  const extra = () => ({ ...config.slots.at(-1)!, project: randomUUID(), grant: { ...grant, slot: randomUUID() } });
  config.slots.unshift(...Array.from({ length: 15 }, extra));
  assert.deepEqual(choose(), grant);
  config.slots.unshift(extra());
  assert.equal(choose(), "登録上限");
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
