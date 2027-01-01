import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { cpSync, existsSync, linkSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse } from "smol-toml";
import type { Source } from "../src/contracts.ts";
import { integration } from "../src/activity/install.ts";
import { writeCatalog } from "../src/activity/files.ts";
import { receive } from "../src/activity/receive.ts";
import { outsideMonitor, saveOutside } from "../src/windows/outside.ts";
import { applyConnection } from "../src/windows/integration.ts";
import { placeOf } from "../src/windows/view/location.ts";
import { gitLab } from "./git-lab.ts";
import { start } from "./windows-client.ts";

const sampleId = "10000000-0000-4000-8000-000000000001";

test("登録外の承認猶予、古い終了、更新途絶、再開、期限切れを区別し、受信後に一時ファイルを消す", async t => {
  const lab = gitLab(t);
  const root = join(lab.data, "hooks");
  writeCatalog(lab.db, [], root);
  let changes = 0;
  const outside = outsideMonitor(root, () => changes++);
  const now = Date.now();
  const tick = (ms: number) => outside.tick(() => new Set(), () => false, now + ms);
  await tick(0);
  const send = (name: string, ms: number, turn = "new", extra = {}) => receive(root, "codex", {
    cwd: lab.data, session_id: sampleId, hook_event_name: name, turn_id: turn, prompt: "本文", ...extra,
  }, new Date(now + ms).toISOString(), saveOutside);
  await send("UserPromptSubmit", 0);
  await send("PermissionRequest", 1000);
  await send("PermissionRequest", 5000);
  await send("Stop", 6000, "old");
  const folder = join(root, "outside");
  assert.equal(readdirSync(folder).length, 3);
  for (const file of readdirSync(folder)) {
    assert.doesNotMatch(readFileSync(join(folder, file), "utf8"), /10000000-0000-4000-8000-000000000001|本文|turnRef/);
  }
  await tick(7000);
  assert.equal(outside.list()[0]?.state, "running");
  assert.deepEqual(readdirSync(folder), []);
  await tick(10999);
  assert.equal(changes, 1);
  await tick(11000);
  assert.equal(outside.list()[0]?.state, "permission");
  await tick(605000);
  assert.equal(outside.list()[0]?.state, "stale");
  await send("PostToolUse", 606000);
  await tick(606000);
  assert.equal(outside.list()[0]?.state, "running");
  await send("PostToolUse", 607000, "new", { tool_name: "request_user_input_async", tool_use_id: "q" });
  await tick(607000);
  assert.ok(outside.list()[0]?.awaitingReply);
  await send("Stop", 608000);
  await tick(608000);
  assert.equal(outside.list()[0]?.state, "awaiting_answer");
  await tick(608000 + 86400000);
  assert.deepEqual(outside.list(), []);
  assert.deepEqual(readdirSync(join(root, "inbox")), []);
});

function setup(t: TestContext) {
  const lab = gitLab(t);
  const runtime = join(lab.data, "配布 試験", "runtime");
  cpSync(resolve("src-tauri/runtime"), runtime, { recursive: true });
  const exe = join(runtime, "board-node.exe");
  const options = { cwd: lab.cwd, env: lab.env, windowsHide: true, timeout: 40000 };
  const launch = () => start(exe, join(runtime, "core.mjs"), options);
  function hook(product: Source, name: string, fields = {}) {
    const input = JSON.stringify({ session_id: sampleId, turn_id: "one", cwd: lab.cwd,
      hook_event_name: name, prompt: "本文は保存しない", ...fields });
    return execFileSync(exe, [join(runtime, "helper.mjs"), "hook", product], { ...options, input, encoding: "utf8" });
  }
  async function mcp(product: Source) {
    const client = new Client({ name: "sample", version: "1" });
    await client.connect(new StdioClientTransport({ command: exe, args: [join(runtime, "helper.mjs"), "mcp", product],
      cwd: lab.cwd, env: lab.env, stderr: "pipe" }));
    async function call(name: string, args: Record<string, unknown>) {
      const response = await client.callTool({ name, arguments: args });
      return JSON.parse((response.content as { text: string }[])[0]!.text);
    }
    return { call, close: () => client.close() };
  }
  return { lab, exe, launch, hook, mcp };
}

test("登録外は両製品の通知だけを受け取り、追加ワークツリーから登録すると通常の監視に切り替わる", async t => {
  const { lab, launch, hook } = setup(t);
  const host = launch();
  try {
    const { generation } = await host.call("hello");
    const waitFor = async (count: number) => {
      for (let i = 0; i < 80; i++) {
        const board = await host.settled();
        if (board.outside.length === count) return board;
        await delay(100);
      }
      assert.fail("登録外の一覧が更新されません");
    };
    assert.equal(hook("codex", "UserPromptSubmit"), "");
    assert.equal(hook("claude", "UserPromptSubmit", { cwd: lab.data, turn_id: null }), "");
    hook("claude", "Stop", { cwd: lab.data, turn_id: null, last_assistant_message: "この本文は残しますか？" });
    hook("codex", "SessionStart", { cwd: "relative", session_id: "無効" });
    const initial = await waitFor(2);
    assert.equal(initial.projects.length, 0);
    assert.equal(initial.rows.length, 0);
    assert.equal(initial.reception.invalid, 0);
    assert.doesNotMatch(JSON.stringify(initial), /10000000-0000-4000-8000-000000000001|本文|session_[0-9a-f]+/);
    const linked = initial.outside.find(n => n.source === "codex")!;
    const plain = initial.outside.find(n => n.source === "claude")!;
    assert.equal(plain.root, null);
    assert.equal(plain.state, "awaiting_answer");
    assert.equal(linked.cwd, lab.cwd);
    assert.equal(linked.root, lab.linked);
    assert.equal(linked.state, "running");
    const folder = join(lab.env.CODEX_HOME, "sessions", "2027", "01", "01");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "rollout-sample-" + sampleId + ".jsonl"), "");
    const chat = { generation, outside: linked.id };
    assert.deepEqual(await host.call("open_chat", chat), { source: "codex", id: sampleId });
    const openClaude = (choice?: string) => host.call("open_chat", { generation, outside: plain.id, choice });
    const sessions = join(lab.env.CLAUDE_CONFIG_DIR, "sessions");
    mkdirSync(sessions, { recursive: true });
    const id = "30000000-0000-4000-8000-000000000003";
    const sessionId = "local_" + id;
    const running = join(sessions, process.pid + ".json");
    const live = { sessionId: sampleId, hostSessionId: sessionId, cwd: lab.data, pid: process.pid };
    writeFileSync(running, JSON.stringify(live));
    assert.deepEqual(await openClaude(), { source: "claude", id });
    writeFileSync(running, JSON.stringify({ ...live, pid: process.pid + 1 }));
    assert.deepEqual((await openClaude()).choices, []);
    const packaged = join(lab.env.LOCALAPPDATA, "Packages", "Claude_sample", "LocalCache", "Roaming",
      "Claude", "claude-code-sessions", "account", "org");
    mkdirSync(packaged, { recursive: true });
    const file = join(packaged, sessionId + ".json");
    const info = { sessionId, cliSessionId: id, title: "試験の会話", cwd: lab.data };
    writeFileSync(file, JSON.stringify({ ...info, priorCliSessionIds: [sampleId] }));
    assert.deepEqual(await openClaude(), { source: "claude", id });
    writeFileSync(file, JSON.stringify(info));
    const alternatives = await openClaude();
    assert.equal(alternatives.reason, "missing");
    assert.equal(alternatives.choices.length, 1);
    assert.equal(alternatives.choices[0].title, info.title);
    assert.ok(!JSON.stringify(alternatives).includes(id));
    const token = alternatives.choices[0].token;
    assert.deepEqual(await openClaude(token), { source: "claude", id });
    assert.equal(await openClaude("0".repeat(64)), null);
    writeFileSync(file, JSON.stringify({ ...info, worktreePath: lab.linked }));
    assert.equal(await openClaude(token), null);
    assert.deepEqual((await openClaude()).choices, []);
    await host.call("add_project", { generation, revision: 0, project: { path: lab.data } }, "failed");
    await host.call("add_project", { generation, revision: 0, project: { path: linked.root, localOnly: true } });
    const added = await waitFor(1);
    assert.equal(added.projects.length, 1);
    assert.ok(added.projects[0]?.localOnly);
    assert.equal(added.outside[0]?.id, plain.id);
    assert.equal(await host.call("open_chat", chat), null);
    assert.ok(added.rows.every(r => !r.sessions.length));
    assert.match(hook("codex", "UserPromptSubmit", { turn_id: "two" }), /turnRef=/);
    hook("claude", "UserPromptSubmit", { cwd: lab.main, session_id: "本体" });
    const nested = join(lab.main, "別のリポジトリ");
    mkdirSync(nested);
    lab.git(nested, "init", "--quiet", "--template=");
    hook("codex", "UserPromptSubmit", { cwd: nested, session_id: "入れ子" });
    const after = await waitFor(2);
    assert.ok(after.outside.some(n => n.root === nested));
    assert.equal(after.rows.filter(r => r.sessions.length === 1).length, 2);
    await host.call("shutdown");
    assert.equal((await host.exit)[0], 0);
  } finally { host.child.kill(); }
});

test("T05 一時設定の4通りの差分と控え、再確認、別の登録の保護、同梱コマンドの参照", async t => {
  const { lab, exe, launch } = setup(t);
  const host = launch();
  try {
    const { generation } = await host.call("hello");
    for (const product of ["codex", "claude"] as const) for (const kind of ["hooks", "mcp"] as const) {
      const codex = product === "codex", hooks = kind === "hooks", toml = codex && !hooks;
      const file = join(codex ? lab.env.CODEX_HOME : lab.env.CLAUDE_CONFIG_DIR,
        hooks ? codex ? "hooks.json" : "settings.json" : toml ? "config.toml" : "worktree-board-mcp.json");
      const before = toml ? '# sample-private\r\n' : '{"other":"sample-private"}\r\n';
      writeFileSync(file, before);
      const args = { generation, product, kind };
      const preview = (extra = {}, error?: string) => host.call("preview_integration", { ...args, ...extra }, error);
      const apply = (token: string, error?: string) => host.call("apply_integration", { generation, token }, error);
      await preview({ file }, "invalid");
      await preview({ backup: "../other" }, "invalid");
      const first = await preview();
      assert.equal(first.file, file);
      assert.ok(first.token && first.changed.length);
      assert.doesNotMatch(JSON.stringify(first), /sample-private|\.ts\b|--db/);
      assert.equal(readFileSync(file, "utf8"), before);
      writeFileSync(file, before + " ");
      await apply(first.token, "integration");
      assert.equal(readFileSync(file, "utf8"), before + " ");
      writeFileSync(file, before);
      const { token } = await preview();
      const backup = await apply(token);
      await apply(token, "integration");
      const after = readFileSync(file, "utf8");
      assert.match(after, /sample-private/);
      const settings = toml ? parse(after) : JSON.parse(after);
      if (hooks) {
        const cmd = settings.hooks.UserPromptSubmit[0].hooks[0].command;
        assert.ok(cmd.includes(exe.replaceAll("\\", "/")));
        assert.ok(cmd.endsWith('helper.mjs" "hook" "' + product + '"'));
      } else {
        const server = (codex ? settings.mcp_servers : settings.mcpServers).board;
        assert.equal(server.command, exe);
        assert.deepEqual(server.args.slice(-2), ["mcp", product]);
        assert.ok(server.args[1].endsWith("helper.mjs"));
      }
      const present = await preview();
      assert.ok(!present.token && present.backups.includes(backup));
      assert.deepEqual(present.review, []);
      const stale = await preview({ backup });
      const copy = join(dirname(file), backup);
      writeFileSync(copy, before + " ");
      await apply(stale.token, "integration");
      assert.equal(readFileSync(file, "utf8"), after);
      writeFileSync(copy, before);
      const undo = await preview({ backup });
      assert.ok(undo.remove && undo.token);
      await apply(undo.token);
      assert.equal(readFileSync(file, "utf8"), before);
      if (hooks) {
        writeFileSync(file, JSON.stringify({ hooks: { Stop: [{ hooks: [{ command: "node x/activity/hook.ts" }] }] } }));
        const mixed = await preview();
        assert.ok(!mixed.token && mixed.review.includes("Stop"));
      }
    }
    await host.call("shutdown");
    assert.equal((await host.exit)[0], 0);
  } finally { host.child.kill(); }
});

test("T05 新しい PC で設定フォルダを作り、4項目の追加・二重登録の防止と解除を確認する", async t => {
  const { lab, launch, exe } = setup(t);
  const co = lab.env.CODEX_HOME = join(lab.data, "新規 Codex");
  const cl = lab.env.CLAUDE_CONFIG_DIR = join(lab.data, "新規 Claude");
  const host = launch();
  try {
    const { generation } = await host.call("hello");
    const preview = () => host.call("preview_integration", { generation, connect: "all" });
    await host.call("preview_integration", { generation, connect: "all", file: "other" }, "invalid");
    await host.call("preview_integration", { generation, product: "codex", kind: "userMcp" }, "invalid");
    const { token, entries } = await preview();
    const files = [join(co, "hooks.json"), join(co, "config.toml"), join(cl, "settings.json"), join(cl, ".claude.json")];
    assert.deepEqual(entries.map((e: any) => e.file), files);
    assert.ok(entries.every((e: any) => e.state === "add"));
    assert.ok(!existsSync(co) && !existsSync(cl));
    const result = await host.call("apply_integration", { generation, token });
    assert.equal(result.state, "saved");
    assert.equal(result.backups.length, 4);
    await host.call("apply_integration", { generation, token }, "integration");
    const current = await preview();
    assert.ok(!current.token && current.entries.every((e: any) => e.state === "ready"));
    assert.ok(!existsSync(join(cl, "worktree-board-mcp.json")));
    const server = JSON.parse(readFileSync(files[3]!, "utf8")).mcpServers.board;
    assert.deepEqual(server, { type: "stdio", command: exe,
      args: ["--disable-warning=ExperimentalWarning", join(dirname(exe), "helper.mjs"), "mcp", "claude"] });
    for (const [i, { product, kind, file }] of entries.entries()) {
      const undo = await host.call("preview_integration", { generation, product, kind, backup: result.backups[i] });
      await host.call("apply_integration", { generation, token: undo.token });
      assert.doesNotMatch(readFileSync(file, "utf8"), /helper\.mjs/);
    }
    await host.call("shutdown");
    assert.equal((await host.exit)[0], 0);
  } finally { host.child.kill(); }
});

test("T05 移動した Windows 版の既存設定だけを一括更新し、控え・自動更新・解除を確認する", async t => {
  const { lab, launch } = setup(t);
  const co = lab.env.CODEX_HOME, cl = lab.env.CLAUDE_CONFIG_DIR;
  const hooks = join(co, "hooks.json"), toml = join(co, "config.toml");
  const dedicated = join(cl, "worktree-board-mcp.json");
  writeFileSync(hooks, '{"hooks":{"Stop":[{"hooks":[{"command":"other"}]}]}}');
  writeFileSync(toml, '\uFEFF# sample-private\r\n[hooks.state.sample]\r\ntrusted_hash = "unchanged"\r\n');
  let host = launch();
  try {
    let { generation } = await host.call("hello");
    const preview = () => host.call("preview_integration", { generation, connect: "all" });
    const apply = (token: string) => host.call("apply_integration", { generation, token });
    const restart = async () => {
      await host.call("shutdown");
      await host.exit;
      host = launch();
      generation = (await host.call("hello")).generation;
    };
    await apply((await preview()).token);
    writeFileSync(dedicated, readFileSync(join(cl, ".claude.json")));
    const ready = await preview();
    assert.equal(ready.automatic, false);
    assert.equal(ready.entries.length, 5);
    const files: string[] = ready.entries.map((e: { file: string }) => e.file);
    const originals = files.map(f => readFileSync(f, "utf8"));
    const previous = originals.map(s => s.replaceAll("配布 試験", "移動前 試験"));
    const move = () => files.forEach((f, i) => writeFileSync(f, previous[i]!));
    move();
    await restart();
    const change = await preview();
    assert.deepEqual(change.entries.map((e: any) => e.state), Array(5).fill("relocate"));
    assert.doesNotMatch(JSON.stringify(change), /sample-private|移動前/);
    assert.deepEqual(files.map(f => readFileSync(f, "utf8")), previous);
    const result = await apply(change.token);
    assert.equal(result.state, "saved");
    assert.equal(result.backups.length, 5);
    for (const [i, f] of files.entries()) {
      assert.equal(readFileSync(join(dirname(f), result.backups[i]), "utf8"), previous[i]);
      assert.equal(readFileSync(f, "utf8"), originals[i]);
    }
    assert.equal((await preview()).token, undefined);
    await host.call("auto_relocate", { generation, enabled: true });
    move();
    const edited = JSON.parse(previous[0]!);
    edited.hooks.Stop[1].hooks[0].timeout = 8;
    writeFileSync(hooks, JSON.stringify(edited));
    await restart();
    assert.equal((await preview()).startup, "review");
    assert.equal((await host.call("list_places")).agentUpdate, "review");
    assert.equal(readFileSync(toml, "utf8"), previous[1]);
    assert.equal((await preview()).token, undefined);
    const duplicate = JSON.parse(previous[0]!);
    duplicate.hooks.Stop.push(duplicate.hooks.Stop[1]);
    writeFileSync(hooks, JSON.stringify(duplicate));
    assert.equal((await preview()).entries[0].state, "review");
    const partial = JSON.parse(previous[0]!);
    delete partial.hooks.SessionStart;
    writeFileSync(hooks, JSON.stringify(partial));
    await restart();
    assert.equal((await preview()).startup, "review");
    assert.equal(readFileSync(hooks, "utf8"), JSON.stringify(partial));
    writeFileSync(hooks, previous[0]!);
    for (const invalid of [previous[1]!.replace("helper.mjs", "other/helper.mjs"),
      previous[1]!.replace('"codex"', '"claude"'), previous[1]! + "enabled = false\r\n"]) {
      writeFileSync(toml, invalid);
      assert.equal((await preview()).entries[1].state, "review");
    }
    move();
    await restart();
    const updated = await preview();
    assert.equal(updated.automatic, true);
    assert.equal(updated.startup.state, "saved");
    assert.equal((await host.call("list_places")).agentUpdate, "updated");
    assert.equal(updated.startup.backups.length, 5);
    assert.deepEqual(files.map(f => readFileSync(f, "utf8")), originals);
    await restart();
    assert.equal((await preview()).startup, undefined);
    assert.equal((await host.call("list_places")).agentUpdate, undefined);
    for (const [i, entry] of ready.entries.entries()) {
      const undo = await host.call("preview_integration", { generation, product: entry.product, kind: entry.kind,
        backup: updated.startup.backups[i] });
      await apply(undo.token);
      assert.doesNotMatch(readFileSync(entry.file, "utf8"), /helper\.mjs|board-node\.exe/);
    }
    assert.match(readFileSync(hooks, "utf8"), /other/);
    assert.match(readFileSync(toml, "utf8"), /unchanged/);
    await restart();
    assert.equal((await preview()).startup, undefined);
    assert.doesNotMatch(readFileSync(hooks, "utf8"), /board-node/);
    await host.call("auto_relocate", { generation, enabled: false });
    await restart();
    assert.equal((await preview()).automatic, false);
    await host.call("shutdown");
    await host.exit;
  } finally { host.child.kill(); }
});

test("T05 エディターは壊れた設定にも対応し、任意パス・存在しないファイル・別ファイルへのリンクを拒否する", async t => {
  const { lab, launch } = setup(t);
  const host = launch();
  try {
    const { generation } = await host.call("hello");
    const args = { generation, product: "claude", kind: "userMcp" };
    const file = join(lab.env.CLAUDE_CONFIG_DIR, ".claude.json");
    await host.call("open_integration", args, "editor");
    await host.call("open_integration", { ...args, path: file }, "invalid");
    await host.call("open_integration", { ...args, product: "codex" }, "invalid");
    writeFileSync(file, '{"sample-private":');
    assert.equal(await host.call("open_integration", args), file);
    const result = await host.call("preview_integration", { generation, connect: "claude" });
    assert.equal(result.entries[1].state, "review");
    assert.equal(result.entries[1].editable, true);
    assert.doesNotMatch(JSON.stringify(result), /sample-private/);
    linkSync(file, join(lab.data, "other.json"));
    await host.call("open_integration", args, "editor");
    await host.call("shutdown");
    await host.exit;
  } finally { host.child.kill(); }
});

test("T05 旧版のフック、MCP、専用ファイルをまとめて移し、別の設定と控えを維持する", async t => {
  const { lab, launch } = setup(t);
  const co = lab.env.CODEX_HOME, cl = lab.env.CLAUDE_CONFIG_DIR;
  const cases = [
    ["codex", "hooks", join(co, "hooks.json")], ["codex", "mcp", join(co, "config.toml")],
    ["claude", "hooks", join(cl, "settings.json")], ["claude", "mcp", join(cl, ".claude.json")],
    ["claude", "mcp", join(cl, "worktree-board-mcp.json")],
  ] as const;
  const old = cases.map(([product, kind, file]) => {
    const base = kind === "hooks" ? { hooks: { Stop: [{ hooks: [{ command: "sample-private" }] }] } } :
      { mcpServers: { other: { command: "sample-private" } }, projects: { sample: {} } };
    writeFileSync(file, file.endsWith(".toml") ? '# sample-private\r\n[mcp_servers.other]\r\ncommand = "other"\r\n' :
      "\uFEFF" + JSON.stringify(base) + "\r\n");
    const plan = integration(product, kind, file, join(lab.data, "旧版.sqlite"));
    plan.apply(plan.preview.code!);
    return readFileSync(file, "utf8");
  });
  const host = launch();
  try {
    const { generation } = await host.call("hello");
    const preview = (connect = "all") => host.call("preview_integration", { generation, connect });
    const { token, entries } = await preview();
    assert.equal(entries.length, 5);
    assert.ok(entries.every((e: any) => e.state === "switch"), JSON.stringify(entries.map((e: any) => e.state)));
    assert.doesNotMatch(JSON.stringify(entries), /sample-private|旧版\.sqlite/);
    const last = cases[4][2];
    writeFileSync(last, old[4] + " ");
    await host.call("apply_integration", { generation, token }, "integration");
    assert.equal(readFileSync(cases[0][2], "utf8"), old[0]);
    writeFileSync(last, old[4]!);
    const result = await host.call("apply_integration", { generation, token: (await preview()).token });
    assert.equal(result.state, "saved");
    assert.equal((await preview()).token, undefined);
    for (const [i, { product, kind, file }] of entries.entries()) {
      const text = readFileSync(file, "utf8");
      assert.match(text, /sample-private/);
      assert.match(text, /helper\.mjs/);
      assert.doesNotMatch(text, /旧版\.sqlite|hook\.ts|cli\.ts/);
      assert.equal(readFileSync(join(dirname(file), result.backups[i]), "utf8"), old[i]);
      if (kind === "hooks") {
        const groups = JSON.parse(text.slice(1)).hooks.Stop;
        assert.equal(groups.length, 2);
      }
      const undo = await host.call("preview_integration", { generation, product, kind, backup: result.backups[i] });
      await host.call("apply_integration", { generation, token: undo.token });
      assert.doesNotMatch(readFileSync(file, "utf8"), /helper\.mjs|hook\.ts|cli\.ts/);
    }
    const file = cases[0][2];
    for (const changed of [old[0]!.replace('"timeout": 3', '"timeout": 8'), '{"hooks":{},"hooks":{}}', '{"hooks":']) {
      writeFileSync(file, changed);
      const blocked = await preview();
      assert.equal(blocked.entries[0].state, "review");
      assert.ok(!blocked.token);
    }
    const claudeOnly = await preview("claude");
    assert.ok(claudeOnly.token && claudeOnly.entries.length === 2);
    writeFileSync(cases[3][2], '{"mcpServers":{"board":{"command":"other"}}}');
    assert.equal((await preview("claude")).token, undefined);
    await host.call("shutdown");
    assert.equal((await host.exit)[0], 0);
  } finally { host.child.kill(); }
});

test("T05 エディターで設定を開いた状態で一括接続し、置換禁止時は3件目の控えと復元を確認する", async t => {
  const { lab, launch } = setup(t);
  const file = join(lab.env.CLAUDE_CONFIG_DIR, "settings.json");
  const seed = '{"other":"sample-private"}';
  writeFileSync(file, seed);
  const original = integration("claude", "hooks", file, join(lab.data, "旧版.sqlite"));
  original.apply(original.preview.code!);
  const before = readFileSync(file, "utf8");
  const host = launch();
  try {
    const { generation } = await host.call("hello");
    for (const shared of [false, true]) {
      const hold = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", [
        "$ErrorActionPreference='Stop'",
        "$stream=[IO.File]::Open($env:WTB_SAMPLE,'Open','Read',$env:WTB_MODE)",
        "try { [Console]::WriteLine('ready'); [void][Console]::ReadLine() } finally { $stream.Dispose() }",
      ].join(";")], {
        cwd: lab.cwd, windowsHide: true, timeout: 15000,
        env: { ...lab.env, WTB_SAMPLE: file, WTB_MODE: shared ? "ReadWrite, Delete" : "ReadWrite" },
      });
      const closed = once(hold, "close");
      try {
        assert.ok(await Promise.race([once(hold.stdout, "data").then(() => true), closed.then(() => false)]));
        const { token } = await host.call("preview_integration", { generation, connect: "all" });
        const result = await host.call("apply_integration", { generation, token });
        assert.doesNotMatch(JSON.stringify(result), /sample-private/);
        assert.equal(result.backups.length, shared ? 4 : 3);
        assert.equal(readFileSync(join(dirname(file), result.backups[2]), "utf8"), before);
        if (!shared) {
          assert.equal(result.state, "restored");
          assert.deepEqual(result.issue, { file: "settings.json", reason: "locked" });
          assert.equal(readFileSync(file, "utf8"), before);
          assert.ok(!existsSync(join(lab.env.CODEX_HOME, "config.toml")));
          assert.ok(!existsSync(join(lab.env.CODEX_HOME, "hooks.json")));
          assert.ok(!existsSync(join(lab.env.CLAUDE_CONFIG_DIR, ".claude.json")));
        } else {
          assert.equal(result.state, "saved");
          const text = readFileSync(file, "utf8");
          assert.match(text, /helper\.mjs/);
          assert.doesNotMatch(text, /hook\.ts/);
          assert.equal(JSON.parse(text).other, "sample-private");
        }
      } finally {
        hold.stdin.end("\n");
        await closed;
      }
    }
    await host.call("shutdown");
    assert.equal((await host.exit)[0], 0);
  } finally { host.child.kill(); }
});

test("T05 途中の保存失敗で原状復帰し、別プロセスが更新した設定だけは上書きしない", t => {
  const lab = gitLab(t);
  const file = join(lab.env.CODEX_HOME, "hooks.json");
  const other = join(lab.env.CLAUDE_CONFIG_DIR, "settings.json");
  const helper = join(lab.data, "helper.mjs"), db = join(lab.data, "sample.sqlite");
  const seed = '{"hooks":{},"other":"sample"}';
  writeFileSync(file, seed);
  for (const concurrent of [false, true]) {
    const first = integration("codex", "hooks", file, db, undefined, helper, true);
    const second = integration("claude", "hooks", other, db, undefined, helper, true);
    const third = integration("claude", "mcp", join(lab.env.CLAUDE_CONFIG_DIR, ".claude.json"), db, undefined, helper, true);
    const result = applyConnection([first, second, { ...third, apply() {
      if (concurrent) writeFileSync(file, '{"other":"edited"}');
      throw new Error();
    } }]);
    assert.equal(result.state, concurrent ? "incomplete" : "restored");
    assert.deepEqual(result.failed, concurrent ? [file] : []);
    assert.equal(readFileSync(file, "utf8"), concurrent ? '{"other":"edited"}' : seed);
    assert.equal(existsSync(other), false);
    assert.equal(readFileSync(join(dirname(file), result.backups[0]!), "utf8"), seed);
  }
});

test("T05・T06 画面なしで停止中の親子と報告を回収し、別のツリーで引き継ぎ、訂正と判断を保存する", { timeout: 60000 }, async t => {
  const { launch, hook, mcp, lab } = setup(t);
  let host = launch();
  const codex = await mcp("codex"), claude = await mcp("claude");
  try {
    const first = await host.call("hello");
    await host.call("add_project", { generation: first.generation, revision: 0, project: { path: lab.main } });
    const rows = (await host.settled()).rows;
    const linked = rows.find(r => !r.snapshot.main)!, main = rows.find(r => r.snapshot.main)!;
    await host.call("shutdown");
    assert.equal((await host.exit)[0], 0);
    function begin(source: Source, fields = {}) {
      const guide = hook(source, "UserPromptSubmit", fields);
      const ref = /turnRef=(turn_[0-9a-f]+)/.exec(guide)?.[1];
      assert.ok(ref);
      return ref;
    }
    const turnRef = begin("codex");
    hook("codex", "PostToolUse", { agent_id: "child", tool_use_id: "first" });
    const where = await codex.call("board_context", { turnRef });
    assert.equal(where.worktreeId, linked.id);
    const initial = { turnRef, worktreeId: linked.id, head: where.head, requestId: "req_initial", expectedRevision: 0,
      create: true, title: "読書記録の検索", stage: "testing", verification: { status: "partial", checked: "一覧を確認" } };
    assert.equal((await codex.call("board_report", initial)).status, "pending");
    hook("codex", "Stop", { last_assistant_message: "開いた画面でサインインしてください。" });
    host = launch();
    const { generation } = await host.call("hello");
    const detail = (row = linked) => host.call("read_place", { generation, ...placeOf(row) });
    async function waitFor(check: () => Promise<boolean>) {
      for (let i = 0; i < 70; i++) {
        if (await check()) return;
        await delay(100);
      }
      assert.fail("受信結果を確認できません");
    }
    await host.settled();
    await waitFor(async () => (await detail()).row.progress?.task?.revision === 1);
    const saved = await detail();
    assert.doesNotMatch(JSON.stringify(saved), /10000000-0000-4000-8000-000000000001|本文は保存しない|サインイン/);
    assert.equal(saved.row.sessions.length, 2);
    const parent = saved.row.sessions.find((s: { parent?: string }) => !s.parent);
    assert.ok(parent.questionId && !parent.missingReport);
    for (const handled of [true, false]) {
      await host.call("change_question", { generation, worktreeId: linked.id, questionId: parent.questionId, handled });
      assert.ok((await detail()).row.sessions.some((s: { state: string }) => s.state === (handled ? "action_handled" : parent.state)));
    }
    assert.equal((await codex.call("board_report", initial)).status, "duplicate");
    const { taskId } = saved.row.progress.task;
    const chat = (target: object, row = linked, error?: string) =>
      host.call("open_chat", { generation, ...placeOf(row), target }, error);
    const codexSession = { source: "codex", key: parent.key };
    assert.equal(await chat(codexSession), null);
    const folder = join(lab.env.CODEX_HOME, "sessions", "2026", "12", "31");
    mkdirSync(folder, { recursive: true });
    writeFileSync(join(folder, "rollout-2026-12-31T12-34-56-" + sampleId + ".jsonl"), "本文は不要");
    const expected = { source: "codex", id: sampleId };
    assert.deepEqual(await chat(codexSession), expected);
    assert.deepEqual(await chat({ taskId, revision: 1 }), expected);
    assert.equal(await chat(codexSession, main), null);
    assert.equal(await chat({ ...codexSession, key: saved.row.sessions.find((s: { parent?: string }) => s.parent).key }), null);
    await chat({ ...codexSession, url: "file:///sample" }, linked, "invalid");
    await chat({ key: "last", source: "claude" }, linked, "invalid");
    assert.equal(saved.row.progress.task.verification.status, "partial");
    assert.equal(saved.row.progress.task.stage, "testing");
    const review = begin("claude");
    const peer = { session_id: "同時進行" };
    begin("claude", peer);
    const target = await claude.call("board_context", { turnRef: review, worktreePath: lab.main, taskId });
    assert.equal(target.worktreeId, main.id);
    assert.equal(target.revision, 1);
    const base = { worktreeId: main.id, head: target.head, title: initial.title, taskId, expectedRevision: 1 };
    const second = await claude.call("board_report", { ...base, requestId: "req_review", stage: "reviewing", turnRef: review });
    assert.equal(second.revision, 2);
    hook("claude", "PostToolUse", { cwd: lab.main, agent_id: "child", tool_use_id: "check" });
    hook("claude", "Stop");
    await waitFor(async () => (await detail(main)).row.sessions.length === 2);
    const claudeDir = join(lab.env.APPDATA, "Claude", "claude-code-sessions", "account", "org");
    mkdirSync(claudeDir, { recursive: true });
    const desktop = "20000000-0000-4000-8000-000000000002";
    function metadata(id: string, isArchived: boolean) {
      const sessionId = "local_" + id;
      writeFileSync(join(claudeDir, sessionId + ".json"), JSON.stringify({ sessionId, cliSessionId: sampleId, isArchived }));
    }
    metadata(desktop, false);
    const current = { taskId, revision: 2 };
    assert.equal(await chat({ taskId, revision: 1 }, main), null);
    assert.deepEqual(await chat(current, main), { source: "claude", id: desktop });
    assert.deepEqual(await chat({ requestId: initial.requestId }, main), expected);
    metadata(sampleId, false);
    const ambiguous = await chat(current, main);
    assert.equal(ambiguous.reason, "multiple");
    assert.equal(ambiguous.choices.length, 2);
    metadata(sampleId, true);
    assert.deepEqual(await chat({ requestId: "req_review" }, main), { source: "claude", id: desktop });
    metadata(desktop, true);
    assert.equal((await chat(current, main)).reason, "archived");
    hook("claude", "SessionEnd", { cwd: lab.main, session_id: "終了通知のみ" });
    await waitFor(async () => (await detail(main)).row.sessions.some((s: { state: string }) => s.state === "ended"));
    const ended = (await detail(main)).row.sessions.find((s: { state: string }) => s.state === "ended");
    assert.equal((await chat({ source: "claude", key: ended.key }, main)).reason, "ended");
    assert.equal((await detail()).row.sessions.length, 3);
    const correction = { ...base, requestId: "req_correct", stage: "on_hold", next: "確認待ち" };
    const correct = (report: object, error?: string) => host.call("correct_report", { generation, taskId, report }, error);
    await correct(correction, "conflict");
    const decision = { action: "keep", requestId: correction.requestId, expectedRevision: 2,
      primary: { taskId, revision: 2 }, worktreeId: main.id };
    await host.call("change_link", { generation, taskId, decision });
    await correct({ ...correction, expectedRevision: 2, requestId: "req_hold" });
    await correct({ ...base, expectedRevision: 3, stage: "done", requestId: "req_done" });
    await correct({ ...base, expectedRevision: 4, stage: "implementing", resume: true, requestId: "req_resume" });
    const final = await detail(main);
    assert.equal(final.row.progress.task.revision, 5);
    assert.equal(final.links.length, 2);
    assert.equal(final.reports.find((r: { requestId: string }) => r.requestId === "req_correct").decision, "keep");
    assert.equal(final.reports.filter((r: { requestId: string }) => r.requestId === "req_initial").length, 1);
    await host.call("shutdown");
    assert.equal((await host.exit)[0], 0);
  } finally {
    host.child.kill();
    await Promise.all([codex.close(), claude.close()]);
  }
});
