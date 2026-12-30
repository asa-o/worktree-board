import { freshness, retained } from "../src/remote/status.ts";
import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { samples } from "./board-fixture.ts";
import { graphSample } from "./graph-fixture.ts";
import { extract } from "../src/cloud/extract.ts";
import { compare, fromLocal, fromShared, pick } from "../src/board-view/model.ts";
import { concern, initial, latest, select } from "../src/ui/view.ts";

test("C16 旅の手帳の同じ枝・先端を PC、枠、場所ごとに識別する", t => {
  const a = samples(t, true).confirmed();
  const row = a.rows.find(r => r.progress?.task?.title === "訪問日の地図ラベル")!;
  row.snapshot.branch = "feature/map";
  a.rows = [row];
  const b = structuredClone(a);
  b.rows[0]!.snapshot.changes!.unstaged = 0;
  b.rows[0]!.snapshot.changes!.tracked = 0;
  const graphs = [graphSample(), graphSample()];
  const tag = { name: "旅の手帳", kind: "tag" as const };
  graphs.forEach((g, i) => g.commits[i]!.refs.push(tag));
  assert.notEqual(...graphs.map(g => g.commits.find(c => c.refs.includes(tag))!.id) as [string, string]);
  const place = randomUUID();
  const read = (board: typeof a, pc: string, id = place) => fromShared(pc, "枠",
    extract(board, row.projectId, ["branch"], () => id).rows[0]!);
  const desk = read(a, "机"), note = read(b, "ノート");
  assert.equal(row.snapshot.head, b.rows[0]!.snapshot.head);
  assert.deepEqual([desk.changes?.unstaged, note.changes?.unstaged], [2, 0]);
  assert.notEqual(desk.key, note.key);
  row.snapshot.branch = "feature/route";
  assert.equal(read(a, "机").key, desk.key);
  assert.notEqual(read(a, "机", randomUUID()).key, desk.key);
  b.projects.find(p => p.id === row.projectId)!.monitoring = false;
  assert.equal(extract(b, row.projectId, [], () => randomUUID()).rows.length, 0);
});

test("C17 ローカルの優先理由・最終活動と v1 で得られる情報を区別する", t => {
  const board = samples(t, "questions").confirmed();
  const ordered = board.rows.map(fromLocal).sort((a, b) => compare(a, b, initial.order));
  assert.deepEqual(ordered.map(v => v.key), select(board, initial).rows.map(r => r.id));
  for (const row of board.rows) {
    const v = fromLocal(row);
    assert.equal(v.at, latest(row));
    assert.deepEqual([v.priority, v.reason], concern(row));
    const shared = fromShared("机", "旅", extract({ ...board, rows: [row] }, row.projectId, [], () => randomUUID()).rows[0]!);
    assert.equal(v.verification, shared.verification);
    assert.equal(v.stage, shared.stage);
    assert.equal(shared.activity.some(a => a.awaitingReply || a.state.startsWith("awaiting")), false);
    if (!row.progress?.task) assert.equal(shared.stage, "unreported");
    assert.doesNotMatch(JSON.stringify(shared), /session_|questionId|架空/);
  }
  assert.ok(ordered.some(v => v.activity.some(a => a.awaitingReply && a.state === "running")));
  assert.ok(ordered.some(v => v.activity.some(a => a.state === "awaiting_action")));
});

test("C17 取り込み済みでも報告段階を完了にせず、取り込み待ちと区別する", t => {
  const board = samples(t, true).confirmed();
  const row = board.rows.find(r => r.progress?.task?.title === "訪問日の地図ラベル")!;
  row.sessions = [];
  row.progress!.task!.stage = "awaiting_merge";
  const data = { ...board, rows: [row] };
  for (const state of ["included", "mapped", "same", "outside", "candidate"] as const) {
    row.snapshot.integration.state = state;
    row.snapshot.branch = "feature/map";
    const local = fromLocal(row);
    const shared = fromShared("机", "旅", extract(data, row.projectId, [], () => randomUUID()).rows[0]!);
    assert.equal(shared.stage, "awaiting_merge");
    assert.equal(shared.reason, local.reason);
    assert.equal(shared.reason, ["included", "mapped", "same"].includes(state) ?
      "取り込みを確認・完了報告待ち" : "取り込み待ち");
  }
});

test("C18 手動変更だけが右ペインの選択を移す", () => {
  assert.equal(pick("a", false, "b", true, true), "b");
  assert.equal(pick("a", false, "b", false, true), "a");
  assert.equal(pick("a", false, undefined, true, true), undefined);
  assert.equal(pick(null, false, "b", true, true), null);
  assert.equal(pick(undefined, false, "b", true, false), undefined);
});

test("C29 途絶・前回値・部分失敗を現在の稼働に含めず、24時間後の復帰と30日の失効を区別", () => {
  const now = Date.now(), at = new Date(now).toISOString();
  const slot = { health: "ok" as const, receivedAt: at, skew: false, fields: [], version: 1, groupId: randomUUID() };
  const after = (seconds: number, seen = at) => freshness(seen, slot, now + seconds * 1000, false);
  assert.equal(after(179).fresh, true);
  assert.deepEqual(after(180), { fresh: false, status: "通信途絶" });
  const newer = new Date(now + 590000).toISOString();
  assert.equal(after(599, newer).fresh, true);
  assert.deepEqual(after(600, newer), { fresh: false, status: "前回値" });
  assert.deepEqual(freshness(at, slot, now, true), { fresh: false, status: "現在不明" });
  assert.equal(freshness(at, { ...slot, health: "partial" }, now, false).fresh, false);
  const day = 86400000, back = new Date(now + day).toISOString();
  assert.equal(after(86400, back).fresh, false);
  assert.equal(freshness(back, { ...slot, receivedAt: back, version: 2 }, now + day, false).fresh, true);
  assert.ok(retained(slot, now + day));
  assert.ok(!retained(slot, now + day * 30));
});
