import assert from "node:assert/strict";
import { join } from "node:path";
import { test } from "node:test";
import { memoStore } from "../src/board/memos.ts";
import { serve } from "../src/board/server.ts";
import { openBoard } from "../src/git/database.ts";
import { samples } from "./board-fixture.ts";
import { gitLab } from "./git-lab.ts";

test("メモ API は認証・保存先・本文を照合し、原文と更新日時を保ってピン留めできる", async t => {
  const service = samples(t);
  const server = await serve(service, 0, new Map());
  const { origin, token } = server;
  const request = (path: string, input?: object) => fetch(origin + "/api/" + path, {
    headers: { authorization: "Bearer " + token, origin, "content-type": "application/json" },
    ...(input ? { method: "POST", body: JSON.stringify(input) } : {}),
  });
  const project = "memos/" + service.list(false).projects[0]!.id;
  try {
    assert.equal((await fetch(origin + "/api/memos")).status, 401);
    assert.equal((await request("memos/repo_missing", { action: "add", body: "本文" })).status, 404);
    for (const body of [" ", "あ".repeat(4001), "token=sample", "途中\0末尾", "\ud800"]) {
      const result = await request("memos", { action: "add", body });
      assert.equal(result.status, 400);
      assert.ok(!(await result.text()).includes("sample"));
    }
    const body = "    整形したコード\n**覚え書き**  \n次の行";
    const [first] = await (await request("memos", { action: "add", body })).json();
    assert.equal(first.body, body);
    const target = { id: first.id, revision: first.revision };
    await request("memos", { action: "add", body: "新しいメモ" });
    assert.deepEqual(await (await request(project)).json(), []);
    assert.equal((await request(project, { action: "delete", ...target })).status, 409);
    const [pinned, next] = await (await request("memos", { action: "pin", pinned: true, ...target })).json();
    assert.equal(pinned.updatedAt, first.updatedAt);
    assert.equal(pinned.pinned, true);
    assert.equal(next.body, "新しいメモ");
    assert.equal((await request("memos", { action: "edit", ...target, body: "古い画面" })).status, 409);
    assert.equal((await request("memos", { action: "move", ...target, revision: pinned.revision, destination: "repo_missing" })).status, 404);
    assert.equal((await (await request("memos")).json()).length, 2);
    assert.ok(!(await (await request("overview")).text()).includes("覚え書き"));
  } finally { await server.close(); }
});

test("メモは監視停止で維持し、記録削除の確認後に変更があれば削除を中止する", async t => {
  const service = samples(t);
  const { memos } = service;
  const id = service.list(false).projects[0]!.id;
  const other = service.list(false).projects[1]!.id;
  memos.change(null, { action: "add", body: "全体" });
  const memo = memos.change(null, { action: "add", body: "移動する" })[0]!;
  memos.change(null, { action: "move", id: memo.id, revision: memo.revision, destination: id });
  memos.change(other, { action: "add", body: "別のプロジェクト" });
  await service.configure(id, { monitoring: false });
  const plan = service.removal(id)!;
  assert.equal(plan.memos, 1);
  const moved = memos.list(id)[0]!;
  assert.equal(moved.body, memo.body);
  memos.change(id, { action: "edit", id: moved.id, revision: moved.revision, body: "編集済み" });
  assert.throws(() => service.removal(id, { confirmation: plan.confirmation }), /変わりました/);
  assert.equal(memos.list(id)[0]!.body, "編集済み");
  service.removal(id, { confirmation: service.removal(id)!.confirmation });
  assert.throws(() => memos.list(id), /保存先/);
  assert.equal(memos.list(null)[0]!.body, "全体");
  assert.equal(memos.list(other)[0]!.body, "別のプロジェクト");
});

test("全体メモは登録なしで保存でき、再起動後も編集と削除ができる", t => {
  const { data } = gitLab(t);
  const file = join(data, "メモ.sqlite");
  const db = openBoard(file);
  const expected = memoStore(db, Date.now).change(null, { action: "add", body: "試験" });
  db.close();
  const reopened = openBoard(file);
  try {
    const store = memoStore(reopened, Date.now);
    assert.deepEqual(store.list(null), expected);
    const { id, revision } = expected[0]!;
    const [edited] = store.change(null, { action: "edit", id, revision, body: "変更後" });
    assert.equal(edited!.body, "変更後");
    assert.deepEqual(store.change(null, { action: "delete", id, revision: edited!.revision }), []);
  } finally { reopened.close(); }
});
