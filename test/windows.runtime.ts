import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { test } from "node:test";
import { placeOf } from "../src/windows/view/location.ts";
import { openBoard } from "../src/git/database.ts";
import { scan } from "../src/git/scan.ts";
import { gitLab } from "./git-lab.ts";
import { maxRequest, version } from "../src/windows/protocol.ts";

import { message, start } from "./windows-client.ts";

test("同梱版で移動先を照合して監視先を変更し、同じ登録で再取得する", async t => {
  const { git, env, main, root, data } = gitLab(t);
  const { call, settled, child, exit } = start(resolve("src-tauri/runtime/board-node.exe"), resolve("src-tauri/runtime/core.mjs"),
    { cwd: data, env, windowsHide: true, timeout: 45000 });
  try {
    const { generation } = await call("hello");
    await call("add_project", { generation, revision: 0, project: { path: main, target: "main" } });
    const board = await settled();
    const project = board.projects[0]!.id;
    const row = board.rows.find(r => r.snapshot.main)!;
    const other = join(root, "別のリポジトリ");
    git(root, "init", "-q", other);
    const edit = { generation, project, revision: board.revision };
    await call("edit_project", { ...edit, patch: { path: other } }, "different_repository");
    const path = join(root, "移動先");
    renameSync(main, path);
    await call("edit_project", { ...edit, patch: { path, name: "手帳", target: "main", localOnly: true } });
    const moved = await settled();
    assert.deepEqual(moved.projects.map(p => [p.id, p.path, p.localOnly]), [[project, path, true]]);
    assert.equal(moved.rows.find(r => r.id === row.id)?.snapshot.path, path);
    await call("shutdown");
    assert.equal((await exit)[0], 0);
  } finally { child.kill(); }
});

test("T03 メインの進み・遅れを追跡先と比較し、Git と取り込み判定を維持する", { timeout: 60000 }, async t => {
  const { git, env, main, data, head, linked, commit } = gitLab(t);
  const { call, settled, child, exit } = start(resolve("src-tauri/runtime/board-node.exe"), resolve("src-tauri/runtime/core.mjs"),
    { cwd: data, env, windowsHide: true, timeout: 55000 });
  try {
    const { generation } = await call("hello");
    await call("add_project", { generation, revision: 0, project: { path: main, target: "main" } });
    assert.ok((await settled()).rows.every(r => !r.snapshot.tracking));
    const before = () => [git(main, "show-ref"), ...["index", "HEAD", "config"].map(f => readFileSync(join(main, ".git", f)))];
    async function rescan() {
      const files = before();
      await call("rescan");
      const board = await settled();
      assert.deepEqual(before(), files);
      assert.ok(!JSON.stringify(board).includes("example.invalid"));
      assert.equal(board.rows.find(r => !r.snapshot.main)?.snapshot.tracking, undefined);
      const row = board.rows.find(r => r.snapshot.main)!.snapshot;
      assert.equal(row.integration.state, "same");
      return row;
    }
    git(main, "remote", "add", "origin", "https://example.invalid/sample.git");
    assert.deepEqual((await rescan()).tracking, { name: "origin/main", head: null });
    git(main, "update-ref", "refs/remotes/origin/main", head);
    assert.deepEqual((await rescan()).tracking?.distance, { ahead: 0, behind: 0 });
    const tip = commit(linked, "追加.txt");
    git(main, "update-ref", "refs/remotes/origin/main", tip);
    const behind = await rescan();
    assert.deepEqual(behind.tracking?.distance, { ahead: 0, behind: 1 });
    assert.equal(behind.gitChangedAt, null);
    commit(main, "独自.txt");
    commit(main, "別の変更.txt");
    assert.deepEqual((await rescan()).tracking?.distance, { ahead: 2, behind: 1 });
    git(main, "remote", "add", "team", "https://example.invalid/team.git");
    git(main, "update-ref", "refs/remotes/team/stable", head);
    git(main, "branch", "--set-upstream-to=team/stable", "main");
    assert.deepEqual((await rescan()).tracking, { name: "team/stable", head, distance: { ahead: 2, behind: 0 } });
    git(main, "update-ref", "-d", "refs/remotes/team/stable");
    assert.deepEqual((await rescan()).tracking, { name: "team/stable", head: null });
    await call("shutdown");
    assert.equal((await exit)[0], 0);
  } finally { child.kill(); }
});

test("T01 別の場所に配置した同梱版で Git を走査し、排他・再起動・通知・旧版との分離を確認する", { timeout: 45000 }, async t => {
  const lab = gitLab(t);
  const runtime = join(lab.data, "試作 アプリ", "runtime");
  cpSync(resolve("src-tauri/runtime"), runtime, { recursive: true });
  const exe = join(runtime, "board-node.exe");
  const core = join(runtime, "core.mjs");
  const env = { ...lab.env, PATH: lab.env.PATH.split(delimiter).filter(p => !existsSync(join(p, "node.exe"))).join(delimiter) };
  const options = { cwd: lab.cwd, env, windowsHide: true, timeout: 25000 };
  const file = join(env.LOCALAPPDATA, "net.worktree-board.desktop", "board.sqlite");
  const hello = message(1, "hello");
  const before = () => ["index", "HEAD", "config"].map(f => readFileSync(join(lab.main, ".git", f)));
  const git = before();
  writeFileSync(join(lab.linked, "追加.txt"), "変更");
  const first = start(exe, core, options);
  try {
    const { generation } = await first.call("hello");
    assert.ok(existsSync(file));
    const status = await first.call("manage_sharing", { generation, operation: { action: "status" } });
    assert.equal(status.ready, false);
    assert.equal(status.state, "未設定");
    await first.call("manage_sharing", { generation, operation: { action: "login", boardId: "別ボード" } }, "invalid");
    await first.call("manage_sharing", { generation, operation: { action: "import", folder: lab.data, code: "" } }, "invalid");
    await first.call("change_reader", { generation, action: "open" });
    assert.equal((await first.call("read_shared", { generation, offset: 0 })).state, "未設定");
    await first.call("change_reader", { generation, action: "login", boardId: "別ボード" }, "invalid");
    await first.call("read_graph", { generation, query: { path: lab.main } }, "invalid");
    await first.call("change_reader", { generation, action: "close" });
    const locked = spawnSync(exe, [core], { ...options, input: hello });
    assert.equal(locked.status, 1);
    assert.equal(locked.stdout.length, 0);
    await first.call("add_project", { generation, revision: 0, project: { path: lab.main } });
    const board = await first.settled();
    assert.equal(board.generation, generation);
    assert.equal(board.git, true);
    assert.match(board.node, /^24\./);
    assert.ok(board.sqlite);
    assert.equal(board.rows.length, 2);
    assert.equal(board.rows.find(r => !r.snapshot.main)?.snapshot.changes?.untracked, 1);
    assert.ok(first.events.length > 0 && first.events.every(e => e.generation === generation));
    assert.deepEqual(before(), git);
    first.child.stdin.end();
    assert.equal((await first.exit)[0], 0);
    const resumed = start(exe, core, options);
    try {
      assert.notEqual((await resumed.call("hello")).generation, generation);
      assert.equal((await resumed.call("list_places")).rows.length, 2);
      await resumed.call("shutdown");
      assert.equal((await resumed.exit)[0], 0);
    } finally { resumed.child.kill(); }
    assert.equal(existsSync(join(env.LOCALAPPDATA, "WorktreeBoard")), false);
    const helper = join(dirname(core), "helper.mjs");
    const mcp = spawnSync(exe, [helper, "mcp", "codex"], { ...options,
      input: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
        protocolVersion: "2025-06-18", clientInfo: { name: "sample", version: "1" }, capabilities: {},
      } }) + "\n" });
    assert.equal(mcp.status, 0);
    assert.equal(JSON.parse(mcp.stdout.toString()).result.serverInfo.name, "worktree-board");
    const hook = spawnSync(exe, [helper, "hook", "claude"], { ...options, input: "{}" });
    assert.equal(hook.status, 0);
    assert.equal(hook.stdout.length, 0);
  } finally { first.child.kill(); }
});

test("T01 版・順序・操作・サイズ・文字コードが不正な要求では DB を開かない", t => {
  const lab = gitLab(t);
  const runtime = resolve("src-tauri/runtime");
  for (const input of [message(1, "hello").replace('"version":' + version, '"version":1'),
    message(1, "list_places"), message(1, "hello", { sql: "sample" }), message(1, "remove"),
    " ".repeat(maxRequest + 1), Buffer.from([255, 10])]) {
    const result = spawnSync(join(runtime, "board-node.exe"), [join(runtime, "core.mjs")],
      { env: lab.env, cwd: lab.data, windowsHide: true, input, timeout: 5000 });
    assert.equal(result.status, 1);
    assert.equal(result.stdout.length, 0);
    assert.equal(result.stderr.length, 0);
  }
  assert.ok(!existsSync(join(lab.env.LOCALAPPDATA, "net.worktree-board.desktop")));
});

test("T03 設定・照合・履歴を同梱版から読み、世代違いと不正な IPC を拒否して Git を維持する", { timeout: 90000 }, async t => {
  const { git, env, main, data, linked, root, head, commit } = gitLab(t);
  const input = Array.from({ length: 102 }, (_, i) => [
    "commit refs/heads/history", "committer Board <board@example.invalid> " + (1760000000 + i) + " +0900",
    "data 4", "test", ...(!i ? ["from " + head] : []), "",
  ].join("\n")).join("\n");
  execFileSync("git", ["fast-import", "--quiet"], { cwd: main, env, input, windowsHide: true });
  const detached = join(root, "先端 固定");
  git(main, "worktree", "add", "--detach", detached, head);
  git(main, "worktree", "lock", detached);
  const tip = commit(linked, "旅程.txt");
  git(main, "branch", "develop", tip);
  const index = git(linked, "rev-parse", "--path-format=absolute", "--git-path", "index");
  const original = () => [join(main, ".git/index"), join(main, ".git/HEAD"), join(main, ".git/config"),
    join(main, "sample.txt"), index, join(linked, "旅程.txt")].map(f => readFileSync(f)).concat(Buffer.from(git(main, "show-ref")));
  const before = original();
  const { call, settled, child, exit } = start(resolve("src-tauri/runtime/board-node.exe"), resolve("src-tauri/runtime/core.mjs"),
    { cwd: data, env, windowsHide: true, timeout: 85000 });
  try {
    const { generation } = await call("hello");
    const project = { path: main, name: "旅の手帳", target: "main" };
    await call("add_project", { generation, revision: 0, project: { ...project, path: "relative" } }, "invalid");
    await call("add_project", { generation, revision: 0, project });
    const first = await settled();
    const id = first.projects[0]!.id;
    const probe = first.rows.find(r => r.snapshot.branch === "probe")!;
    assert.equal(probe.snapshot.integration.state, "outside");
    assert.ok(first.rows.some(r => r.snapshot.detached && r.snapshot.locked));
    const place = placeOf(probe);
    const detail = await call("read_place", { generation, ...place });
    assert.equal(detail.row.snapshot.head, tip);
    assert.equal(detail.events.length, 1);
    await call("read_place", { generation, ...place, registration: 999 }, "conflict");
    await call("read_place", { generation, ...place, id: "shared_sample" }, "invalid");
    const edit = { generation, revision: first.revision, project: id, patch: { worktreeId: place.id, target: "develop" }, place };
    await call("edit_project", { ...edit, revision: 0 }, "conflict");
    await call("edit_project", { ...edit, place: { ...place, head } }, "conflict");
    await call("edit_project", edit);
    const changed = await settled();
    const row = changed.rows.find(r => r.id === place.id)!.snapshot;
    assert.equal(row.integration.state, "same");
    assert.equal(row.base?.integration.state, "outside");
    const list = (scope: object, page: object, error?: string) => call("list_commits", { generation, scope, page }, error);
    const scope = { project: id };
    const from = { offset: 0 };
    await list({ ...scope, args: ["--all"] }, from, "invalid");
    await list(scope, { offset: 100 }, "invalid");
    await list({ ...place, head }, from, "history_changed");
    const ancestors = await list(place, from);
    assert.deepEqual(ancestors.commits.map((c: { id: string }) => c.id), [tip, head]);
    const page = await list(scope, from);
    assert.equal(page.commits.length, 100);
    assert.ok(page.more);
    const cursor = { offset: 100, version: page.version };
    const last = await list(scope, cursor);
    assert.equal(last.commits.length, 4);
    assert.equal(last.version, page.version);
    assert.deepEqual(original(), before);
    git(main, "branch", "new-ref");
    await list(scope, cursor, "history_changed");
    git(main, "worktree", "remove", linked);
    git(main, "worktree", "add", "-q", linked, "probe");
    await call("rescan");
    const next = await settled();
    const replacement = next.rows.find(r => r.snapshot.branch === "probe" && r.snapshot.presence === "registered")!;
    assert.notEqual(replacement.id, place.id);
    assert.equal(replacement.snapshot.generation, 2);
    assert.equal(replacement.snapshot.target, "main");
    await call("edit_project", { ...edit, revision: next.revision }, "conflict");
    await list(place, from, "history_changed");
    await call("edit_project", { generation, revision: next.revision, project: id, patch: { name: "旅行", target: "develop" } });
    const renamed = await settled();
    assert.equal(renamed.projects[0]?.name, "旅行");
    assert.equal(renamed.projects[0]?.target, "develop");
    await call("edit_project", { generation, revision: renamed.revision, project: id, patch: { monitoring: false } });
    assert.equal((await settled()).rows.length, 0);
    const history = await settled(true);
    assert.ok(history.rows.some(r => r.archived === "stopped"));
    await list(scope, from, "missing");
    await call("add_project", { generation, revision: history.revision, project });
    assert.equal((await settled()).projects.find(p => p.monitoring)?.id, id);
    await call("shutdown");
    assert.equal((await exit)[0], 0);
  } finally { child.kill(); }
});

test("T03 競合・浅い履歴・bare・未作成の先端と部分失敗を別々に表示する", { timeout: 60000 }, async t => {
  const { git, env, main, data, linked, root, commit } = gitLab(t);
  commit(main, "sample.txt", "本流");
  commit(linked, "sample.txt", "競合");
  assert.throws(() => git(linked, "merge", "main"));
  const loose = join(root, "未作成"), bare = join(root, "bare.git");
  git(main, "init", "--initial-branch=main", loose);
  git(main, "init", "--bare", bare);
  const { child, exit, call, settled } = start(resolve("src-tauri/runtime/board-node.exe"), resolve("src-tauri/runtime/core.mjs"),
    { cwd: data, env, windowsHide: true, timeout: 55000 });
  try {
    const { generation } = await call("hello");
    let board = await settled();
    for (const path of [main, loose, bare]) {
      await call("add_project", { generation, revision: board.revision, project: { path, target: "main" } });
      board = await settled();
    }
    assert.ok(board.rows.some(r => r.snapshot.changes?.conflicts === 1));
    assert.ok(board.rows.some(r => r.snapshot.bare));
    assert.ok(board.rows.some(r => r.snapshot.integration.reason === "unborn"));
    const project = board.rows.find(r => r.snapshot.branch === "probe")!.projectId;
    writeFileSync(join(main, ".git/shallow"), git(main, "rev-parse", "HEAD") + "\n");
    writeFileSync(join(main, ".git/index.lock"), "一時試験");
    await call("rescan");
    board = await settled();
    assert.ok(board.partial && !board.failed);
    assert.ok(board.rows.some(r => r.snapshot.issues.includes("index_locked")));
    assert.ok(board.rows.some(r => r.snapshot.bare));
    assert.equal((await call("list_commits", { generation, scope: { project }, page: { offset: 0 } })).shallow, true);
    await call("shutdown");
    assert.equal((await exit)[0], 0);
  } finally { child.kill(); }
});

test("T03 旧 ID の対応と同等候補を区別し、過去の先端の再照合で最終記録を書き換えない", { timeout: 45000 }, async t => {
  const { configs, run, git, main, linked, env, data, commit } = gitLab(t);
  const old = commit(linked, "同じ.txt");
  commit(main, "同じ.txt");
  // 同一ツリーで異なる先端にする。
  git(main, "commit", "--amend", "-qm", "まとめた変更");
  const current = git(main, "rev-parse", "HEAD");
  assert.notEqual(current, old);
  const profile = join(env.LOCALAPPDATA, "net.worktree-board.desktop");
  mkdirSync(profile);
  const file = join(profile, "board.sqlite");
  const repo = { path: main, target: "main", mappings: [{ old, mapped: current, source: "試験", confirmedAt: new Date().toISOString() }] };
  writeFileSync(file + ".json", JSON.stringify({ repositories: [repo] }));
  {
    using db = openBoard(file);
    const saved = await scan(db, configs({}), { git: run, now: () => new Date(Date.now() - 120000) });
    assert.equal(saved.repositories[0]!.worktrees.find(w => !w.main)?.integration.state, "candidate");
    git(main, "worktree", "remove", linked);
    await scan(db, configs(repo), { git: run, now: () => new Date(Date.now() - 60000) });
  }
  const { child, exit, call, settled } = start(resolve("src-tauri/runtime/board-node.exe"), resolve("src-tauri/runtime/core.mjs"),
    { cwd: data, env, windowsHide: true, timeout: 40000 });
  try {
    const { generation } = await call("hello");
    const past = (await settled(true)).rows.find(r => r.archived === "ended")!;
    const place = { generation, ...placeOf(past) };
    assert.equal(past.snapshot.head, old);
    const recheck = await call("recheck_place", place);
    assert.equal(recheck.integration.state, "mapped");
    assert.equal(recheck.integration.mapped, current);
    assert.deepEqual((await call("read_place", place)).row.snapshot, past.snapshot);
    await call("shutdown");
    assert.equal((await exit)[0], 0);
  } finally { child.kill(); }
});
