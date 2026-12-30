// 通信を切った新しい Windows Sandbox の中だけで実行する。
import assert from "node:assert/strict";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { existsSync, cpSync, copyFileSync, mkdirSync, openSync, closeSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";

const integration = process.argv[2] === "--integration";
const root = join(process.env.LOCALAPPDATA, integration ? "Worktree Board W1" : "Worktree Board 試験");
const bridge = join(root, "worktree-board-bridge.exe");
const marker = join(root, "active-version.txt");
const versions = join(root, "versions");
const old = join(versions, "0.0.1"), next = join(versions, "0.0.2");
const repo = join(root, "架空の 開発");
const file = join(root, "試験.sqlite");
const standard = join(process.env.LOCALAPPDATA, "WorktreeBoard/board.sqlite");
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
const board = async (dir, initial = false) => {
  const begin = performance.now();
  const app = integration ? start(join(dir, "node.exe"), [join(dir, "resident.mjs"),
    ...initial ? ["--local", "--db", file, "--port", "0"] : []]) :
    start(join(dir, "board-probe.exe"), []);
  if (integration && !initial) assert.match(await app.read(), /^permits [1-9]\d*$/);
  assert.equal(await app.read(), integration && initial ? "local" : "ready");
  result[dir === old ? "startMs" : "restartMs"] = Math.round(performance.now() - begin);
  return app;
};
// 確認ダイアログへの応答だけを代替。アプリと同じ標準入出力で同梱コードを動かす。
async function migrate() {
  assert.equal(process.env.USERNAME, "BoardProbe");
  step("手動起動版のリンクを作成");
  const args = [join(root, "src/board/cli.ts"), "--db", file, "--port", "0", "--config", file + ".json"];
  const script = [
    "$ErrorActionPreference='Stop'", "$shell=New-Object -ComObject WScript.Shell",
    "$dir=[Environment]::GetFolderPath('DesktopDirectory')",
    "$path=Join-Path $dir 'Worktree Board.lnk'", "if (Test-Path -LiteralPath $path) { throw 'exists' }",
    "$link=$shell.CreateShortcut($path)", "$link.TargetPath=$env:BOARD_NODE",
    "$link.WorkingDirectory=$env:BOARD_ROOT", "$link.Arguments=$env:BOARD_ARGS", "$link.Save()",
  ].join(";");
  execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    ...opts, env: { ...process.env, BOARD_ROOT: root, BOARD_NODE: process.execPath,
      BOARD_ARGS: args.map(a => '"' + a + '"').join(" ") + " --open" },
  });
  for (const mode of ["cancel", "apply", "resume"]) {
    step("移行の確認 " + mode);
    const app = start(process.execPath, [join(old, "configure.mjs"), "location"]);
    if (mode !== "resume") {
      const line = await app.read();
      assert.match(line, /^confirm /);
      assert.ok(Buffer.from(line.slice(8), "base64").toString().includes(file));
      app.child.stdin.write(mode + "\n");
    }
    if (mode !== "cancel") assert.equal(await app.read(), "ready ok");
    await app.stop();
    assert.ok(!existsSync(standard));
  }
  result.migrated = true;
}

async function configurations() {
  assert.equal(process.env.USERNAME, "BoardProbe");
  step("製品設定の確認と解除");
  const profile = join(root, "試験ユーザー");
  const codex = join(profile, ".codex"), claude = join(profile, ".claude");
  const user = join(profile, ".claude.json");
  mkdirSync(profile);
  mkdirSync(codex);
  mkdirSync(claude);
  const original = JSON.stringify({ mcpServers: { peer: { command: "other" } }, account: "sample-private" });
  writeFileSync(user, original);
  const env = { ...process.env, USERPROFILE: profile };
  delete env.CODEX_HOME;
  delete env.CLAUDE_CONFIG_DIR;
  const configure = async (product, kind, mode, response) => {
    const app = spawn(process.execPath, [join(old, "configure.mjs"), product, kind, mode], {
      env, cwd: old, windowsHide: true, timeout: 15000, stdio: ["pipe", "pipe", "ignore"],
    });
    const exit = once(app, "exit");
    const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
    const read = async type => {
      const line = (await lines.next()).value;
      assert.equal(line.split(" ")[0], type);
      const text = Buffer.from(line.split(" ")[1], "base64").toString();
      assert.ok(!text.includes("sample-private"));
      return text;
    };
    try {
      assert.match(await read("confirm"), /worktree-board-bridge\.exe/);
      app.stdin.end(response + "\n");
      if (response === "apply") assert.match(await read("notice"), mode === "add" ? /確認待ち/ : /解除しました/);
    } finally {
      if (!app.stdin.writableEnded) app.stdin.end();
      assert.equal((await exit)[0], 0);
    }
  };
  await configure("codex", "hooks", "add", "cancel");
  assert.deepEqual(readdirSync(codex), []);
  for (const product of ["codex", "claude"]) {
    for (const kind of ["hooks", "mcp"]) {
      await configure(product, kind, "add", "apply");
      await configure(product, kind, "remove", "apply");
    }
  }
  assert.equal(readFileSync(user, "utf8"), original);
  assert.equal(readFileSync(join(codex, "config.toml"), "utf8"), "");
  assert.deepEqual(JSON.parse(readFileSync(join(codex, "hooks.json"), "utf8")), {});
  assert.deepEqual(JSON.parse(readFileSync(join(claude, "settings.json"), "utf8")), {});
  // 解除処理の試験用に1種類だけ再追加し、一部を利用者が変更する。
  await configure("codex", "hooks", "add", "apply");
  const path = join(codex, "hooks.json");
  const hooks = JSON.parse(readFileSync(path, "utf8"));
  hooks.hooks.Stop[0].hooks[0].timeout = 7;
  hooks.sample = true;
  writeFileSync(path, JSON.stringify(hooks));
  result.settings = 4;
}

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
  if (integration) {
    mkdirSync(join(process.env.LOCALAPPDATA, "WorktreeBoard"));
    assert.equal(readFileSync(marker, "utf8"), "0.0.1");
    for (const args of [["codex", "hook", "--db", file], ["other", "mcp"], ["claude", "bridge.mjs"]]) {
      assert.equal(spawnSync(bridge, args, opts).status, 2);
    }
  }
  writeFileSync(file + ".json", JSON.stringify({ repositories: [{ path: repo }] }));
  step("旧版起動");
  if (integration) {
    const manual = await board(old, true);
    await manual.stop();
    await migrate();
  }
  const first = await board(old);
  if (integration) await configurations();
  step("旧版 MCP");
  const mcp = integration ? start(bridge, ["codex", "mcp"]) : start(join(old, "node.exe"), [join(old, "board.mjs"), "mcp"]);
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
  let before = await context();
  for (let i = 0; integration && before.head !== head && i < 30; i++) {
    await delay(250);
    before = await context();
  }
  assert.equal(before.head, head);
  assert.equal(before.revision, 0);
  try {
    closeSync(openSync(join(old, "node.exe"), "r+"));
    result.locked = false;
  } catch (e) {
    if (!["EBUSY", "EPERM", "EACCES"].includes(e.code)) throw e;
    result.locked = true;
  }
  if (integration) {
    assert.throws(() => closeSync(openSync(bridge, "r+")), { code: /^(EBUSY|EACCES|EPERM)$/ });
    step("使用中の解除を保留");
    const cleanup = spawnSync(join(root, "Uninstall.exe"), ["/S", "_?=" + root],
      { ...opts, windowsVerbatimArguments: true });
    assert.equal(cleanup.status, 1);
    assert.ok(existsSync(bridge) && existsSync(join(old, "resident.mjs")));
    step("固定コマンドの使用中に新版を追加");
  } else step("新版展開の強制終了");
  const update = mode => execFileSync("C:/Input/verify.exe", ["0.0.2", mode], opts);
  if (!integration) {
    update("interrupt");
    assert.ok(existsSync(next + ".new") && !existsSync(next));
  }
  assert.equal((await context()).head, head);
  step("新版を再展開");
  const begin = performance.now();
  const distribution = integration && existsSync("C:/Tests/distribution");
  if (distribution) {
    await first.stop();
    step("常駐側で署名検証、控え、適用、起動検査");
    cpSync("C:/Tests/offline-test", join(root, "offline-test"), { recursive: true });
    const runner = join(root, "resident-test.exe");
    copyFileSync("C:/Input/resident-test.exe", runner);
    execFileSync(runner, ["--ignored", "--exact", "update::tests::install_in_guest"], { ...opts, timeout: 130000 });
    assert.equal(readFileSync("C:/Result/update.txt", "utf8"), "ok");
    assert.equal(readFileSync(marker, "utf8"), "0.0.2");
    const dirs = readdirSync(join(process.env.LOCALAPPDATA, "WorktreeBoard")).filter(n => n.startsWith("before-update-"));
    assert.equal(dirs.length, 1);
    result.activated = true;
  } else update("install");
  result.installMs = Math.round(performance.now() - begin);
  assert.ok(!existsSync(next + ".new") && existsSync(next));
  assert.equal((await context()).worktreeId, before.worktreeId);
  step("切り替えと停止中の受信");
  const stop = performance.now();
  if (!distribution) await first.stop();
  if (integration && !distribution) {
    // W6 の切り替え動作を代替。壊れた指定で既定版を勝手に採用しない。
    writeFileSync(marker, "../0.0.1");
    assert.equal(spawnSync(bridge, ["codex", "hook"], opts).status, 1);
    writeFileSync(marker + ".next", "0.0.2");
    renameSync(marker + ".next", marker);
  }
  const hook = JSON.stringify({ hook_event_name: "UserPromptSubmit", session_id: "sample-session",
    turn_id: "sample-turn", cwd: repo });
  // 同じ入力を二度送っても取り込みは一度だけ。
  for (let i = 0; i < 2; i++) {
    const output = execFileSync(integration ? bridge : join(old, "node.exe"),
      integration ? ["codex", "hook"] : ["board.mjs", "hook"], { ...opts, cwd: old, input: hook,
        stdio: ["pipe", "pipe", "pipe"] });
    if (integration && !i) assert.match(output.toString(), /turnRef=turn_/);
  }
  const inbox = file + ".hooks/inbox";
  assert.equal(readdirSync(inbox).filter(name => name.endsWith(".ready")).length, 2);
  if (integration) {
    step("新版の会話と旧版の並行動作");
    const fresh = start(bridge, ["claude", "mcp"]);
    fresh.child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {
      protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "fresh", version: "1" },
    } }) + "\n");
    assert.equal(JSON.parse(await fresh.read()).result.serverInfo.name, "worktree-board");
    assert.throws(() => closeSync(openSync(join(next, "node.exe"), "r+")), { code: /^(EBUSY|EACCES|EPERM)$/ });
    assert.equal((await context()).head, head);
    await fresh.stop();
  }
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
  if (integration) closeSync(openSync(bridge, "r+"));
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
