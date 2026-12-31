import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { cpSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { parse } from "smol-toml";
import type { Source } from "../src/contracts.ts";
import { placeOf } from "../src/windows/view/location.ts";
import { gitLab } from "./git-lab.ts";
import { start } from "./windows-client.ts";

function setup(t: TestContext) {
  const lab = gitLab(t);
  const runtime = join(lab.data, "配布 試験", "runtime");
  cpSync(resolve("src-tauri/runtime"), runtime, { recursive: true });
  const exe = join(runtime, "board-node.exe");
  const options = { cwd: lab.cwd, env: lab.env, windowsHide: true, timeout: 40000 };
  const launch = () => start(exe, join(runtime, "core.mjs"), options);
  function hook(product: Source, name: string, fields = {}) {
    const input = JSON.stringify({ session_id: "架空の識別子", turn_id: "one", cwd: lab.cwd,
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
    assert.doesNotMatch(JSON.stringify(saved), /架空の識別子|本文は保存しない|サインイン/);
    assert.equal(saved.row.sessions.length, 2);
    const parent = saved.row.sessions.find((s: { parent?: string }) => !s.parent);
    assert.ok(parent.questionId && !parent.missingReport);
    for (const handled of [true, false]) {
      await host.call("change_question", { generation, worktreeId: linked.id, questionId: parent.questionId, handled });
      assert.ok((await detail()).row.sessions.some((s: { state: string }) => s.state === (handled ? "action_handled" : parent.state)));
    }
    assert.equal((await codex.call("board_report", initial)).status, "duplicate");
    const { taskId } = saved.row.progress.task;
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
