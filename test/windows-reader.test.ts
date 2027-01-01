import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { detail, directory, event, graph, graphRead, noticesRead, publication, pulse, sharedNotice } from "../src/cloud-contract/reader.ts";
import { freshness } from "../src/windows/freshness.ts";
import { query, type Channel } from "../src/windows/direct.ts";
import { reader } from "../src/windows/reader.ts";
import { initial } from "../src/ui/view.ts";
import { localPC, worktrees } from "../src/windows/view/worktrees.ts";
import { samples } from "./board-fixture.ts";

function fixture() {
  const sample = JSON.parse(readFileSync("docs/windows-reader-v3.json", "utf8"));
  const first = directory.parse(sample.directory).slots[0]!, second = { ...first, pc: randomUUID(), slot: randomUUID() };
  const view = publication.parse(sample.view);
  const extra = detail.parse(sample.detail);
  const notice = sharedNotice.parse(sample.notice);
  const local = randomUUID(), calls: unknown[] = [];
  let now = Date.parse(pulse.parse(sample.pulse).receivedAt);
  let response: unknown;
  const r = reader(() => true, () => {}, () => {}, () => now);
  function attach(s: typeof first, history = true) {
    const link: Channel = { send() {}, async read(q) { calls.push(q); return response; } };
    const feed = r.connect(s.pc, s.name, local, link);
    const { slot, project, pc, epoch } = s;
    const catalog = { kind: "catalog" as const, pc, recipient: local, slots: [{ slot, project, epoch, text: true, history }] };
    const value = { v: 3, kind: "snapshot", boardId: local, pc, generation: 1, epoch, slot, seq: 2, capturedAt: view.capturedAt,
      quality: "complete", rows: view.rows, details: extra.details };
    const send = (patch = {}) => feed({ kind: "snapshot", slot, head: null, value: { ...value, ...patch } });
    return { feed, catalog, send };
  }
  const a = attach(first);
  a.feed(a.catalog);
  a.send();
  const current = () => r.read(0).slots[0]!;
  return { ...a, attach, r, first, second, view, extra, notice, calls, current,
    history: event.parse(sample.event), page: graph.parse(sample.graph),
    respond(value: unknown) { response = value; }, advance(ms: number) { now += ms; } };
}

test("同名の PC とプロジェクトも別に扱い、切断時はその PC だけを前回値にする", t => {
  const { first, second, r, attach, advance } = fixture();
  const b = attach(second);
  b.feed(b.catalog);
  b.send();
  const local = samples(t).list(false);
  const device = { pc: randomUUID(), generation: 1, name: first.name, projects: [] };
  const board = { ...local, outside: [], device, generation: "a", revision: 1, git: true, node: "24", sqlite: "3" };
  const select = (pc: string, project = "") => {
    const { slots, now } = r.read(0);
    return worktrees(board, { ...initial, project, pc }, slots, now);
  };
  const all = select("");
  assert.equal(all.items.length, local.rows.length + 2);
  assert.equal(all.devices.size, 3);
  assert.equal(all.remoteProjects.size, 2);
  const id = [...all.remoteProjects.keys()][0]!;
  assert.equal(select("", id).items.length, 1);
  assert.equal(select(first.pc).rows.length, 0);
  assert.equal(select(first.pc).items.length, 1);
  assert.equal(select(localPC).items.length, local.rows.length);
  assert.equal(select(localPC, id).items.length, 0);
  r.disconnect(first.pc);
  assert.equal(select(first.pc).counts[2], 0);
  assert.equal(select(first.pc).items.length, 1);
  assert.equal(select(second.pc).counts[2], 1);
  advance(180000);
  assert.equal(select(second.pc).counts[2], 0);
  r.disconnect(first.pc, true);
  assert.equal(select("").items.length, local.rows.length + 1);
});

test("なりすまし、逆順、重複、未知の操作、別の枠、旧接続からのデータを拒否する", () => {
  const f = fixture();
  const b = f.attach(f.second);
  assert.throws(() => b.send());
  assert.throws(() => b.feed(f.catalog));
  assert.throws(() => b.feed({ ...b.catalog, recipient: randomUUID() }));
  assert.throws(() => b.feed({ ...b.catalog, slots: f.catalog.slots }));
  for (const patch of [{ seq: 1 }, { seq: 2 }, { pc: f.second.pc }, { slot: f.second.slot }, { epoch: 3 },
    { boardId: randomUUID() }, { generation: 2 }, { path: "sample" }]) {
    assert.throws(() => f.send({ seq: 3, ...patch }));
  }
  assert.ok(!query.safeParse({ kind: "change_memo", input: {} }).success);
  f.attach(f.first);
  assert.throws(() => f.send({ seq: 3 }));
});

test("接続し直しても同じ共有枠の古い通番と重複を拒否し、新しい許可世代だけ初期化する", () => {
  const f = fixture();
  const b = f.attach(f.first);
  b.feed(b.catalog);
  const changed = { ...b.catalog.slots[0]!, history: false };
  assert.throws(() => b.feed({ ...b.catalog, slots: [{ ...changed, slot: randomUUID() }, changed] }));
  assert.equal(f.r.read(0).slots.length, 1);
  assert.throws(() => b.send({ seq: 1, rows: [], details: null }));
  assert.throws(() => b.send({ seq: 2 }));
  assert.equal(f.current().slot, f.first.slot);
  assert.equal(f.current().online, false);
  b.send({ seq: 3 });
  assert.equal(f.current().online, true);
  const epoch = f.first.epoch + 1;
  b.feed({ ...b.catalog, slots: [{ ...b.catalog.slots[0]!, epoch }] });
  assert.equal(f.current().view, null);
  b.send({ epoch, seq: 1 });
  assert.equal(f.current().view?.epoch, epoch);
});

test("一覧と詳細は同一の版に限定し、一部失敗時と切断中は前回の一覧を残す", async () => {
  const f = fixture(), { r, first, view } = f;
  const place = view.rows[0]!.placeId;
  const read = () => r.readDetail(first.slot, view.version, place);
  const state = () => freshness(f.current(), r.read(0).now);
  assert.equal(state(), "同期済み");
  assert.deepEqual(await read(), f.extra.details[0]);
  await assert.rejects(r.readDetail(first.slot, view.version, randomUUID()));
  f.advance(600000);
  f.feed({ kind: "beat" });
  assert.equal(state(), "前回値");
  f.send({ seq: 3, quality: "partial", rows: [], details: null });
  assert.equal(state(), "一部取得失敗");
  assert.equal(f.current().view?.rows.length, 1);
  r.disconnect(first.pc);
  assert.equal(state(), "切断");
  assert.deepEqual(await read(), f.extra.details[0]);
  await assert.rejects(r.readTimeline(first.slot, view.version, place, null));
  const b = f.attach(first);
  b.feed(b.catalog);
  assert.equal(state(), "切断");
  b.send({ seq: 4, rows: [], details: null });
  assert.deepEqual(f.current().view?.rows, []);
  await assert.rejects(read());
  b.feed({ ...b.catalog, slots: [] });
  assert.deepEqual(r.read(0).slots, []);
});

test("通知の送り主・期限と続きを照合し、送信停止後の応答を破棄する", async () => {
  const f = fixture(), { r, notice, view } = f;
  const input = { slot: notice.slot, version: view.version, cursor: null };
  const read = () => r.readNotices(notice.slot, view.version, null);
  assert.ok(noticesRead.safeParse(input).success);
  assert.ok(!noticesRead.safeParse({ ...input, cursor: "../別の枠" }).success);
  await assert.rejects(r.readNotices(notice.slot, view.version, notice.id));
  assert.equal(f.calls.length, 0);
  for (const patch of [{ slot: f.second.slot }, { pc: f.second.pc }, { expiresAt: view.receivedAt }]) {
    f.respond({ items: [{ ...notice, ...patch }], next: null });
    await assert.rejects(read());
  }
  f.respond({ items: [notice], next: null });
  assert.deepEqual(await read(), { items: [notice], next: null });
  const pending = read();
  f.feed({ ...f.catalog, slots: [] });
  await assert.rejects(pending);
});

test("時系列と Git 履歴の対象・許可・版・期限・続きの位置を確認する", async () => {
  const f = fixture(), r = f.r, p = f.view.rows[0]!.placeId;
  const timeline = () => r.readTimeline(f.first.slot, f.view.version, p, null);
  f.respond({ items: [f.history.item], next: null });
  assert.deepEqual((await timeline()).items, [f.history.item]);
  f.respond({ items: [{ ...f.history.item, placeId: randomUUID() }], next: null });
  await assert.rejects(timeline());
  const q = graphRead.parse({ slot: f.first.slot, kind: "projectGraph", version: f.view.version, placeId: null, cursor: null });
  assert.equal(graphRead.safeParse({ ...q, ref: "main" }).success, false);
  f.respond(f.page);
  assert.deepEqual(await r.graph(q), f.page);
  for (const patch of [{ pc: f.second.pc }, { epoch: 1 }, { version: f.history.version }, { expiresAt: f.view.receivedAt }]) {
    f.respond({ ...f.page, ...patch });
    await assert.rejects(r.graph(q));
  }
  const next = randomUUID();
  f.respond({ ...f.page, page: { ...f.page.page, more: true }, next });
  await r.graph(q);
  const before = f.calls.length;
  await assert.rejects(r.graph({ ...q, kind: "worktreeGraph", placeId: p, cursor: next }));
  assert.equal(f.calls.length, before);
  f.respond({ ...f.page, cursor: next, root: randomUUID() });
  await assert.rejects(r.graph({ ...q, cursor: next }));
  f.respond({ ...f.page, cursor: next });
  assert.equal((await r.graph({ ...q, cursor: next })).root, f.page.root);
  const b = f.attach({ ...f.first, epoch: f.first.epoch + 1 }, false);
  b.feed(b.catalog);
  b.send();
  await assert.rejects(r.graph({ ...q, version: f.current().view!.version }));
});
