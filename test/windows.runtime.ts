import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { gitLab } from "./git-lab.ts";
import { maxRequest, type Change, type Places } from "../src/windows/protocol.ts";

function message(id: number, op: string, args = {}) {
  return JSON.stringify({ version: 1, id, op, args }) + "\n";
}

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
  const start = () => {
    const child = spawn(exe, [core], options);
    const exit = once(child, "exit");
    const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
    const events: Change[] = [];
    let next = 0;
    const call = async (op: string, args = {}) => {
      const id = ++next;
      child.stdin.write(message(id, op, args));
      for (;;) {
        const line = await lines.next();
        assert.ok(!line.done);
        const reply = JSON.parse(line.value);
        assert.equal(reply.version, 1);
        if (!reply.change) {
          assert.equal(reply.id, id);
          assert.equal(reply.error, undefined);
          return reply.result;
        }
        assert.equal(reply.change.sequence, events.length + 1);
        assert.deepEqual(Object.keys(reply.change).sort(), ["generation", "ids", "sequence"]);
        events.push(reply.change);
      }
    };
    return { child, exit, call, events };
  };
  const before = () => ["index", "HEAD", "config"].map(f => readFileSync(join(lab.main, ".git", f)));
  const git = before();
  writeFileSync(join(lab.linked, "追加.txt"), "変更");
  const first = start();
  try {
    const { generation } = await first.call("hello");
    assert.ok(existsSync(file));
    const locked = spawnSync(exe, [core], { ...options, input: hello });
    assert.equal(locked.status, 1);
    assert.equal(locked.stdout.length, 0);
    await first.call("add_project", { path: lab.main });
    const board: Places = await first.call("list_places");
    assert.equal(board.generation, generation);
    assert.equal(board.git, true);
    assert.match(board.node, /^24\./);
    assert.ok(board.sqlite);
    assert.equal(board.rows.length, 2);
    assert.equal(board.rows.find(r => !r.main)?.changes?.untracked, 1);
    assert.ok(first.events.length > 0 && first.events.every(e => e.generation === generation));
    assert.deepEqual(before(), git);
    first.child.stdin.end();
    assert.equal((await first.exit)[0], 0);
    const resumed = start();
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
  for (const input of [message(1, "hello").replace('"version":1', '"version":2'),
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
