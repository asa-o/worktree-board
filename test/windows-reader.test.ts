import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { detail, directory, event, graph, graphRead, noticesRead, publication, pulse, sharedNotice } from "../src/cloud-contract/reader.ts";
import { freshness } from "../src/windows/freshness.ts";
import { observePlaces, type Documents } from "../src/windows/reader.ts";
import { initial } from "../src/ui/view.ts";
import { localPC, worktrees } from "../src/windows/view/worktrees.ts";
import { samples } from "./board-fixture.ts";

function fixture() {
  const sample = JSON.parse(readFileSync("docs/windows-reader-v3.json", "utf8"));
  const catalog = directory.parse(sample.directory);
  const first = catalog.slots[0]!, second = { ...first, pc: randomUUID(), slot: randomUUID() };
  const view = publication.parse(sample.view);
  const extra = detail.parse(sample.detail);
  const history = event.parse(sample.event);
  const page = graph.parse(sample.graph);
  const beat = pulse.parse(sample.pulse);
  const board = randomUUID(), path = "boardsV3/" + board;
  const callbacks = new Map<string, Parameters<Documents["watch"]>[1]>();
  const calls: string[] = [];
  let now = Date.parse(beat.receivedAt);
  let response: unknown;
  const source: Documents = {
    watch(key, accept) { callbacks.set(key, accept); return () => { callbacks.delete(key); }; },
    get(key) { calls.push(key); return Promise.resolve(response); },
  };
  let own: "paused" | "active" | undefined;
  const reader = observePlaces(source, board, () => now, () => {}, grant => {
    if (grant.pc !== first.pc || !own) return;
    return own === "paused" ? own : { rows: [{ ...view.rows[0]!, text: { title: "最新" } }], details: extra.details };
  });
  const send = (key: string, value?: unknown, cached = false, denied = false) =>
    callbacks.get(path + "/" + key)!(value, cached, denied);
  const list = "directory/current", key = "views/" + first.slot;
  send(list, { ...catalog, slots: [first, second] });
  send("pulses/" + first.pc, beat);
  send("pulses/" + second.pc, beat);
  send(key, view);
  const other = { ...view, pc: second.pc, version: view.version.replace(first.slot, second.slot) };
  send("views/" + second.slot, other);
  const current = () => reader.current().slots[0]!;
  return { send, current, key, list, callbacks, calls, first, second, view, other, catalog, beat, extra, history, page, reader,
    notice: sharedNotice.parse(sample.notice),
    respond: (value: unknown) => { response = value; }, local: (value: typeof own) => { own = value; },
    advance: (ms: number) => { now += ms; } };
}

test("T12 手元に共有枠がない場合も他の PC を表示し、別世代と同名のプロジェクトを混ぜない", t => {
  const { first, second, reader, advance } = fixture();
  t.after(reader.close);
  const local = samples(t).list(false);
  const device = { pc: first.pc, generation: first.generation + 1, name: first.name, projects: [] };
  const board = { ...local, device, generation: "a", revision: 1, git: true, node: "24", sqlite: "3" };
  const select = (pc: string, project = "") => {
    const { slots, now } = reader.current();
    return worktrees(board, { ...initial, project, pc }, slots, now);
  };
  const all = select("");
  assert.equal(all.items.length, local.rows.length + 2);
  assert.equal(all.devices.size, 3);
  assert.equal(all.remoteProjects.size, 1);
  const id = [...all.remoteProjects.keys()][0]!;
  assert.equal(select("", id).items.length, 2);
  assert.equal(select(first.pc).rows.length, 0);
  assert.equal(select(first.pc).items.length, 1);
  assert.equal(select(second.pc).items.length, 1);
  assert.equal(select(localPC).items.length, local.rows.length);
  assert.equal(select(localPC, id).items.length, 0);
  assert.equal(select(second.pc).counts[2], 1);
  advance(180000);
  assert.equal(select(second.pc).counts[2], 0);
  assert.equal(select(second.pc).items.length, 1);
  device.generation = first.generation;
  assert.equal(select("").items.length, local.rows.length + 1);
});

test("T14 目録変更、別の枠、任意カーソル、期限切れの通知を返さない", async () => {
  const f = fixture(), { reader, notice, view } = f;
  const query = { slot: notice.slot, version: view.version, cursor: null };
  const read = () => reader.readNotices(query.slot, view.version, null);
  assert.ok(noticesRead.safeParse(query).success);
  assert.ok(!noticesRead.safeParse({ ...query, cursor: "../別の枠" }).success);
  assert.ok(!noticesRead.safeParse({ ...query, readAt: "既読" }).success);
  await assert.rejects(reader.readNotices(query.slot, view.version, notice.id));
  assert.equal(f.calls.length, 0);
  f.respond(notice);
  assert.deepEqual(await read(), { items: [notice], next: null });
  f.respond({ ...notice, slot: f.second.slot });
  await assert.rejects(read());
  f.respond(notice);
  const pending = read();
  f.send(f.list, { ...f.catalog, revision: 2 });
  await assert.rejects(pending);
  f.send("pulses/" + f.first.pc, f.beat);
  f.send(f.key, view);
  f.advance(Date.parse(notice.expiresAt) - reader.current().now);
  assert.deepEqual(await read(), { items: [], next: null });
  reader.close();
});

test("T12 同名・同じ場所 ID の2台、手元の優先と停止、死活・受信・切断・期限を区別する", () => {
  const f = fixture(), status = () => freshness(f.current(), f.reader.current().now);
  assert.equal(f.callbacks.size, 5);
  assert.equal(f.reader.current().slots.length, 2);
  const title = () => f.reader.current().slots.map(s => s.view?.rows[0]?.text?.title);
  f.local("active");
  assert.deepEqual(title(), ["最新", "旅程の並べ替え"]);
  assert.equal(status(), "この PC");
  f.local("paused");
  assert.equal(status(), "共有停止中");
  assert.deepEqual(title(), ["旅程の並べ替え", "旅程の並べ替え"]);
  f.local(undefined);
  f.advance(179999);
  assert.equal(status(), "同期済み");
  f.advance(1);
  assert.equal(status(), "通信途絶");
  f.advance(359999);
  f.send("pulses/" + f.first.pc, { ...f.beat, receivedAt: new Date(f.reader.current().now).toISOString() });
  assert.equal(status(), "同期済み");
  f.advance(1);
  assert.equal(status(), "前回値");
  f.send(f.key, { ...f.view, quality: "partial" });
  assert.equal(status(), "一部取得失敗");
  f.send(f.key, { ...f.view, capturedAt: new Date(Date.parse(f.view.receivedAt) - 120000).toISOString() });
  assert.equal(status(), "時刻差あり");
  f.local("active");
  f.send(f.list, undefined, true);
  assert.equal(status(), "閲覧側切断");
  assert.equal(title()[0], "旅程の並べ替え");
  f.advance(30 * 86400000);
  assert.equal(f.current().view, null);
  assert.equal(status(), "保存期限切れ");
  f.reader.close();
  assert.equal(f.callbacks.size, 0);
});

test("T12 目録の改訂後と権限失効後に旧値を残さず、許可外の欄や別版の後着を拒否する", async () => {
  const f = fixture(), r = f.reader, p = f.view.rows[0]!.placeId;
  const read = () => r.readDetail(f.first.slot, f.view.version, p);
  f.respond(f.extra);
  assert.equal((await read())?.ahead, 2);
  f.respond({ ...f.extra, version: f.other.version });
  await assert.rejects(read());
  f.respond(f.extra);
  const delayed = read();
  const accept = [...f.callbacks].find(([key]) => key.endsWith(f.key))![1];
  f.send(f.list, { ...f.catalog, revision: 2, slots: [{ ...f.first, fields: [] }] });
  await assert.rejects(delayed);
  accept(f.view, false, false);
  assert.equal(f.current().view, null);
  f.send(f.key, f.view);
  assert.equal(f.current().view, null);
  f.send(f.key, f.other);
  assert.equal(f.current().view, null);
  f.send(f.list, { ...f.catalog, v: 4 });
  assert.equal(r.current().state, "更新が必要");
  assert.equal(r.current().slots.length, 0);
  f.send(f.list, undefined, false, true);
  assert.equal(r.current().state, "権限失効");
  assert.equal(f.callbacks.size, 1);
  r.close();
});

test("T13 時系列と Git ページで場所、許可、版、期限とカーソルを照合する", async () => {
  const f = fixture(), r = f.reader, p = f.view.rows[0]!.placeId;
  const timeline = () => r.readTimeline(f.first.slot, f.view.version, p, null);
  f.respond(f.history);
  assert.deepEqual((await timeline()).items, [f.history.item]);
  f.respond({ ...f.history, item: { ...f.history.item, placeId: randomUUID() } });
  await assert.rejects(timeline());
  const q = graphRead.parse({ slot: f.first.slot, kind: "projectGraph", version: f.view.version, placeId: null, cursor: null });
  assert.equal(graphRead.safeParse({ ...q, ref: "main" }).success, false);
  f.respond(f.page);
  assert.deepEqual(await r.readGraph(q), f.page);
  for (const patch of [{ pc: f.second.pc }, { epoch: 1 }, { version: f.other.version }, { expiresAt: f.view.receivedAt },
    { page: { ...f.page.page, commits: [{ ...f.page.page.commits[0]!, author: "未許可" }] } }]) {
    f.respond({ ...f.page, ...patch });
    await assert.rejects(r.readGraph(q));
  }
  const next = randomUUID();
  f.respond({ ...f.page, page: { ...f.page.page, more: true }, next });
  await r.readGraph(q);
  const before = f.calls.length;
  await assert.rejects(r.readGraph({ ...q, slot: f.second.slot, version: f.other.version, cursor: next }));
  await assert.rejects(r.readGraph({ ...q, kind: "worktreeGraph", placeId: p, cursor: next }));
  assert.equal(f.calls.length, before);
  f.respond({ ...f.page, cursor: next, root: randomUUID() });
  await assert.rejects(r.readGraph({ ...q, cursor: next }));
  f.respond({ ...f.page, cursor: next });
  assert.equal((await r.readGraph({ ...q, cursor: next })).root, f.page.root);
  r.close();
});
