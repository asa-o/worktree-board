import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { delimiter, isAbsolute, join } from "node:path";
import { runBoard } from "../src/board/runtime.ts";
import { findGit, reader } from "../src/git/read.ts";
import { StorageError } from "../src/git/storage.ts";
import { createLab } from "../src/probe/lab.ts";

test("常駐版は相対 PATH を除き、監視先の外で決めた Git を使う", async t => {
  const lab = createLab();
  t.after(lab.close);
  assert.throws(() => findGit(["", ".", ".."].join(delimiter)), /Git/);
  const git = findGit(process.env.PATH!);
  assert.ok(isAbsolute(git));
  const read = reader(5000, { ...lab.env, PATH: lab.data }, git);
  assert.match((await read(lab.main, ["--version"]))!, /^git version /);
});

test("端末と常駐で保存先と資源を分離し、起動失敗・異常終了でもロックを返す", async t => {
  const lab = createLab();
  t.after(lab.close);
  const file = join(lab.data, "試験 用.sqlite");
  const dist = join(lab.data, "画面");
  const options = { file, port: 0, dist };
  const noop = async () => {};
  await assert.rejects(runBoard(options, noop), { code: "ENOENT" });
  mkdirSync(join(dist, "assets"), { recursive: true });
  writeFileSync(join(dist, "index.html"), "版別の画面");
  await assert.rejects(runBoard({ ...options, file: join(lab.main, "不可.sqlite") }, noop), StorageError);
  await assert.rejects(runBoard(options, async ({ server }) => {
    assert.equal(await (await fetch(server.origin)).text(), "版別の画面");
    assert.equal((await fetch(server.origin + "/api/overview")).status, 401);
    await assert.rejects(runBoard(options, noop), /使用中/);
    const port = Number(new URL(server.origin).port);
    await assert.rejects(runBoard({ ...options, port, file: ":memory:" }, noop), { code: "EADDRINUSE" });
    throw new Error("終了試験");
  }), /終了試験/);
  await runBoard(options, async ({ service }) => {
    assert.equal(service.list(false).rows.length, 0);
  });
});
