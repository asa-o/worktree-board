import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { dpapi } from "../src/cloud/credentials.ts";
import { localShare } from "../src/cloud/local.ts";
import { extract } from "../src/cloud/extract.ts";
import { samples } from "./board-fixture.ts";

test("C1 メモリ DB では接続も資格作成も行わない", () => {
  const s = localShare(":memory:", () => assert.fail(), () => assert.fail());
  assert.equal(s.api().enabled, false);
  s.close();
});
test("C1 選択した確定行だけを匿名化し、表示件名・秘密・パスは送らない", t => {
  const board = samples(t, true).list(false);
  const item = board.rows[0]!;
  item.snapshot.subject = "架空の件名";
  item.snapshot.branch = "secret=fake";
  const { rows, omitted } = extract(board, item.projectId, ["branch", "title"], () => randomUUID());
  const body = JSON.stringify(rows);
  assert.equal(rows.length, 26);
  assert.ok(omitted > 0);
  assert.doesNotMatch(body, /secret|架空|session_|wt_|repo_|task_|subject|path|turn_|\.git/);
  assert.equal(extract(board, "unselected", [], () => assert.fail()).rows.length, 0);
  item.snapshot.worktreeId = null;
  assert.equal(extract(board, item.projectId, [], () => randomUUID()).rows.length, 25);
  assert.equal(extract(board, item.projectId, [], () => randomUUID()).partial, true);
});
test("C3 Windows の現在のユーザーだけで復号する DPAPI 往復", { skip: process.platform !== "win32" }, () => {
  const input = randomBytes(32);
  const saved = dpapi(input, true);
  assert.ok(!saved.includes(input));
  assert.ok(dpapi(saved, false).equals(input));
});
