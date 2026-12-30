import { test } from "node:test";
import assert from "node:assert/strict";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { importTarget, announce, launcher, reopen, shortcuts } from "../src/board/startup.ts";
import { legacyLinks, legacyOptions, shortcutArguments } from "../src/board/legacy.ts";
import { configuredTarget } from "../src/cloud/credentials.ts";
import { serve } from "../src/board/server.ts";
import { samples } from "./board-fixture.ts";
import { createLab } from "../src/probe/lab.ts";

test("接続先は初回だけ取り込み、別の接続先・余計な設定・不正入力で置き換えない", t => {
  const lab = createLab();
  t.after(lab.close);
  const input = join(lab.data, "接続先.json");
  const value = { projectId: "fictional-board", region: "asia-northeast1", boardDomain: "board.example.com" };
  const run = (item: unknown) => {
    writeFileSync(input, JSON.stringify(item));
    importTarget(input, lab.data);
  };
  assert.throws(() => run({ ...value, example: true }));
  assert.throws(() => run({ ...value, projectId: "demo-unknown" }));
  assert.equal(configuredTarget(lab.data), undefined);
  run(value);
  run(value);
  assert.throws(() => run({ ...value, projectId: "fictional-alternative" }));
  assert.throws(() => run({ ...value, boardDomain: "other.example.com" }));
  assert.deepEqual(configuredTarget(lab.data), value);
});

test("旧接続先は同じプロジェクトとリージョンの場合だけ独自ドメインを取り込める", t => {
  const lab = createLab();
  t.after(lab.close);
  const dir = join(lab.data, "WorktreeBoard/firebase/production");
  mkdirSync(dir, { recursive: true });
  const file = join(dir, "firebase-target.json"), input = join(lab.data, "更新.json");
  const legacy = { projectId: "fictional-board", region: "asia-northeast1" };
  writeFileSync(file, JSON.stringify(legacy));
  const next = { ...legacy, boardDomain: "board.example.com" };
  for (const value of [legacy, { ...next, region: "us-central1" }, { ...next, boardDomain: "fake.web.app" }]) {
    writeFileSync(input, JSON.stringify(value));
    assert.throws(() => importTarget(input, lab.data));
    assert.deepEqual(configuredTarget(lab.data), legacy);
  }
  writeFileSync(input, JSON.stringify(next));
  importTarget(input, lab.data);
  assert.deepEqual(configuredTarget(lab.data), next);
});

const windows = { skip: process.platform !== "win32" };
test("起動済み PC の呼び出しは専用の資格で行い、古い資格と API 鍵を拒否", windows, async t => {
  const lab = createLab();
  const file = join(lab.data, "試験.sqlite");
  writeFileSync(file, "");
  let opened = 0;
  const control = launcher(file, 0, undefined, () => opened++);
  const service = samples(t, false);
  const server = await serve(service, 0, undefined, undefined, "https://board.example.invalid", control);
  t.after(async () => { await server.close(); lab.close(); });
  const call = (token: string) => fetch(server.origin + "/pc/open", {
    method: "POST", headers: { origin: server.origin, Authorization: "Bearer " + token },
  });
  assert.equal((await call(server.token)).status, 401);
  assert.equal((await call("a".repeat(43))).status, 401);
  const hosting = "https://board.example.invalid";
  const stop = announce(file, server.origin, control.proof, hosting, lab.data);
  assert.equal(await reopen(file, "https://other.example.invalid", lab.data), false);
  assert.ok(await reopen(file, hosting, lab.data));
  assert.equal(opened, 1);
  stop();
  assert.equal(await reopen(file, hosting, lab.data), false);
  assert.equal(opened, 1);
});

test("Windows リンクを一時フォルダーにだけ作成し、ログオン用と画面用の引数を区別", windows, t => {
  const lab = createLab();
  t.after(lab.close);
  const folders = { desktop: join(lab.data, "画面"), logon: join(lab.data, "起動") };
  assert.deepEqual(legacyLinks(folders), { options: undefined, desktop: false, logon: false });
  assert.ok(!existsSync(folders.desktop) && !existsSync(folders.logon));
  for (const dir of Object.values(folders)) mkdirSync(dir);
  const file = join(lab.data, "旅の 手帳.sqlite");
  const install = (port: number) => shortcuts(file, port, undefined, { desktop: true, logon: true }, folders);
  assert.deepEqual(legacyLinks(folders), { options: undefined, desktop: false, logon: false });
  install(0);
  assert.deepEqual(legacyLinks(folders), { options: { file, port: 0 }, desktop: true, logon: true });
  for (const [kind, dir] of Object.entries(folders)) {
    const path = join(dir, "Worktree Board.lnk");
    assert.equal(existsSync(path), true);
    const bytes = readFileSync(path);
    assert.ok(bytes.includes(Buffer.from(file, "utf16le")));
    assert.equal(bytes.includes(Buffer.from("--open", "utf16le")), kind === "desktop");
    assert.equal(bytes.includes(Buffer.from("#pc=", "utf16le")), false);
  }
  assert.throws(() => install(12));
});

test("T15 手動起動版のリンクで保存先・設定・ポートを特定し、手編集や別プログラムは拒否", () => {
  const root = join(import.meta.dirname, "試験 ソース");
  const target = join(root, "node.exe");
  const file = join(root, "別 保存先.sqlite");
  const config = join(root, "任意 設定.json");
  const args = shortcutArguments(root, file, 34567, config);
  const record = { root, target, args, desktop: false };
  assert.deepEqual(legacyOptions(record), { file, port: 34567, config });
  assert.deepEqual(legacyOptions({ ...record, desktop: true, args: args + " --open" }), { file, port: 34567, config });
  for (const bad of [args + " --open", args + " --extra", args.replace("34567", "65536"),
    args.replace(file, "relative"), args.replace("--port", "--db"), args.replace("cli.ts", "other.ts")]) {
    assert.throws(() => legacyOptions({ ...record, args: bad }));
  }
  assert.throws(() => legacyOptions({ ...record, target: join(root, "other.exe") }));
});

test("T15 別 DB のリンク同士が一致しないときは空の DB を作らない", windows, t => {
  const lab = createLab();
  t.after(lab.close);
  const folders = { desktop: join(lab.data, "画面"), logon: join(lab.data, "起動") };
  for (const folder of Object.values(folders)) mkdirSync(folder);
  const file = join(lab.data, "以前の 保存先.sqlite");
  const config = join(lab.data, "設定.json");
  shortcuts(file, 50001, config, { desktop: true, logon: false }, folders);
  assert.deepEqual(legacyLinks(folders), { options: { file, port: 50001, config }, desktop: true, logon: false });
  shortcuts(file + ".other", 50001, config, { desktop: false, logon: true }, folders);
  assert.throws(() => legacyLinks(folders));
  assert.ok(!existsSync(file) && !existsSync(file + ".other"));
});
