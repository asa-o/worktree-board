// 通信を切った新しい Windows Sandbox の中だけで実行する。
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, openSync, closeSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const root = join(process.env.LOCALAPPDATA, "Worktree Board 試験");
const versions = join(root, "versions");
const old = join(versions, "0.0.1"), next = join(versions, "0.0.2");
const repo = join(root, "架空の 開発");
const file = join(root, "試験.sqlite");
const result = {};
const opts = { windowsHide: true, timeout: 90000, stdio: ["ignore", "pipe", "pipe"] };
let phase = "開始";
const save = () => writeFileSync("C:/Result/metrics.json", JSON.stringify({ phase, ...result }));
const step = value => { phase = value; save(); };
const start = (exe, args) => {
  const child = spawn(exe, args, { cwd: root, windowsHide: true });
  child.stderr.on("data", bytes => {
    const code = bytes.toString().match(/\b(ERR_[A-Z_]+|EACCES|ENOENT|EPERM|TypeError|SyntaxError|ReferenceError|AssertionError)\b/);
    if (code) result.childError = code[1];
  });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const exit = once(child, "exit");
  return {
    child,
    async read() {
      const value = await lines.next();
      if (value.done) result.childExit = child.exitCode;
      assert.ok(!value.done);
      return value.value;
    },
    async stop() {
      child.stdin.end();
      assert.equal((await exit)[0], 0);
    },
  };
};
const board = async dir => {
  const begin = performance.now();
  const app = start(join(dir, "board-probe.exe"), []);
  assert.equal(await app.read(), "ready");
  result[dir === old ? "startMs" : "restartMs"] = Math.round(performance.now() - begin);
  return app;
};
async function exercise() {
  assert.equal(import.meta.dirname, "C:\\Tests");
  assert.equal(process.execPath.toLowerCase(), join(old, "node.exe").toLowerCase());
  assert.equal(process.version, "v24.18.1");
  assert.ok(!existsSync(file));
  step("一時 Git");
  mkdirSync(repo);
  const git = (...args) => execFileSync("git.exe", args, { ...opts, cwd: repo, encoding: "utf8" }).trim();
  result.git = git("--version");
  git("init", "-q", "-b", "main", "--template=");
  git("-c", "user.name=Board", "-c", "user.email=board@example.invalid", "commit", "--allow-empty", "-qm", "試験");
  const head = git("rev-parse", "HEAD");
  writeFileSync(file + ".json", JSON.stringify({ repositories: [{ path: repo }] }));
  step("旧版起動");
  const first = await board(old);
  step("旧版 MCP");
  const mcp = start(join(old, "node.exe"), [join(old, "board.mjs"), "mcp"]);
  let id = 0;
  const request = async (method, params) => {
    mcp.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: ++id, method, params }) + "\n");
    const message = JSON.parse(await mcp.read());
    assert.equal(message.id, id);
    assert.ok(message.result);
    return message.result;
  };
  await request("initialize", { protocolVersion: "2025-06-18", capabilities: {},
    clientInfo: { name: "probe", version: "1.0" } });
  mcp.child.stdin.write('{"jsonrpc":"2.0","method":"notifications/initialized"}\n');
  const tools = await request("tools/list", {});
  assert.deepEqual(tools.tools.map(tool => tool.name), ["board_context", "board_report"]);
  const call = async (name, args) => JSON.parse((await request("tools/call", { name, arguments: args })).content[0].text);
  const context = () => call("board_context", { worktreePath: repo });
  const before = await context();
  assert.equal(before.head, head);
  assert.equal(before.revision, 0);
  try {
    closeSync(openSync(join(old, "node.exe"), "r+"));
    result.locked = false;
  } catch (e) {
    if (!["EBUSY", "EPERM", "EACCES"].includes(e.code)) throw e;
    result.locked = true;
  }
  step("新版展開の強制終了");
  const update = mode => execFileSync("C:/Input/verify.exe", ["0.0.2", mode], opts);
  update("interrupt");
  assert.ok(existsSync(next + ".new") && !existsSync(next));
  assert.equal((await context()).head, head);
  step("新版を再展開");
  const begin = performance.now();
  update("install");
  result.installMs = Math.round(performance.now() - begin);
  assert.ok(!existsSync(next + ".new") && existsSync(next));
  assert.equal((await context()).worktreeId, before.worktreeId);
  step("切り替えと停止中の受信");
  const stop = performance.now();
  await first.stop();
  const hook = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sample-session",
    turn_id: "sample-turn", cwd: repo });
  // 同じ入力を二度送っても取り込みは一度だけ。
  for (let i = 0; i < 2; i++) {
    execFileSync(join(old, "node.exe"), ["board.mjs", "hook"], { ...opts, cwd: old, input: hook,
      stdio: ["pipe", "pipe", "pipe"] });
  }
  const inbox = file + ".hooks/inbox";
  assert.equal(readdirSync(inbox).filter(name => name.endsWith(".ready")).length, 2);
  const report = { worktreeId: before.worktreeId, head, requestId: "req_sample_board_update", expectedRevision: 0,
    create: true, title: "試験", stage: "testing" };
  assert.equal((await call("board_report", report)).status, "pending");
  step("新版起動");
  const second = await board(next);
  result.downtimeMs = Math.round(performance.now() - stop);
  step("旧版 MCP の再送と整合性");
  let after;
  for (let i = 0; i < 20; i++) {
    after = await context();
    if (after.revision === 1) break;
    await delay(250);
  }
  assert.equal(after.worktreeId, before.worktreeId);
  assert.equal(after.revision, 1);
  assert.equal((await call("board_report", report)).status, "duplicate");
  assert.equal((await context()).revision, 1);
  await mcp.stop();
  await second.stop();
  using db = new DatabaseSync(file, { readOnly: true });
  result.events = db.prepare("SELECT count(*) AS n FROM events WHERE kind='turn.started'").get().n;
  result.reports = db.prepare("SELECT count(*) AS n FROM reports").get().n;
  result.waiting = readdirSync(inbox).filter(name => name.endsWith(".ready")).length;
  assert.equal(result.events, 1);
  assert.equal(result.reports, 1);
  assert.equal(result.waiting, 0);
  assert.equal(db.prepare("PRAGMA integrity_check").get().integrity_check, "ok");
  step("完了");
}
const watchdog = setTimeout(() => process.exit(2), 180000);
try {
  await exercise();
  clearTimeout(watchdog);
} catch (e) {
  // 出力するのは試験の区間・分類と試験コード上の行番号のみ。
  result.failure = /^[A-Z_]+$/.test(e.code) ? e.code : "ERROR";
  result.line = e.stack?.match(/guest.mjs:(\d+)/)?.[1];
  save();
  process.exit(1);
}
