import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { parse } from "smol-toml";
import { integration } from "../src/activity/install.ts";
import { handler } from "../src/activity/setup.ts";
import { gitLab } from "./git-lab.ts";

const secret = "token=only-in-existing-config";
for (const product of ["claude", "codex"] as const) {
  test("D1 " + product + " 既存・無効化・後からの編集を保護し、追加したフックだけを解除する", t => {
    const { data } = gitLab(t);
    const file = join(data, "フック 設定.json");
    const db = join(data, "試験.sqlite");
    const peer = { matcher: "resume", hooks: [{ command: secret }] };
    const stop = { hooks: [handler(product, db + ".hooks")] };
    const original = { disableAllHooks: true, permissions: { allow: [secret] },
      hooks: { Stop: [stop], SessionStart: [peer], SessionEnd: [{ hooks: [handler(product, data)] }] } };
    const input = "\uFEFF" + JSON.stringify(original);
    writeFileSync(file, input);
    const setup = (remove?: string) => integration(product, "hooks", file, db, remove);
    const plan = setup();
    assert.ok(plan.preview.disabled);
    assert.deepEqual(plan.preview.review, ["SessionEnd"]);
    assert.ok(!JSON.stringify(plan.preview).includes(secret));
    assert.ok(!plan.preview.changed.includes("Stop"));
    assert.throws(() => plan.apply("誤った番号"));
    assert.equal(readFileSync(file, "utf8"), input);
    writeFileSync(file, input + "\n");
    assert.throws(() => plan.apply(plan.preview.code!));
    assert.throws(() => setup().apply(plan.preview.code!));
    assert.deepEqual(readdirSync(data), ["フック 設定.json"]);
    const current = setup();
    const backup = join(data, current.apply(current.preview.code!));
    assert.equal(readFileSync(backup, "utf8"), input + "\n");
    assert.equal(setup().preview.code, null);
    const installed = JSON.parse(readFileSync(file, "utf8").slice(1));
    assert.deepEqual(installed.hooks.SessionStart, [peer, stop]);
    installed.hooks.PostToolUse[0].hooks[0].timeout = 15;
    installed.hooks.SessionStart.push({ hooks: [{ command: "後から追加" }] });
    writeFileSync(file, JSON.stringify(installed));
    const undo = setup(backup);
    assert.deepEqual(undo.preview.review, ["PostToolUse"]);
    undo.apply(undo.preview.code!);
    const after = JSON.parse(readFileSync(file, "utf8"));
    assert.deepEqual(after, { ...original, hooks: { ...original.hooks,
      SessionStart: [peer, installed.hooks.SessionStart[2]], PostToolUse: installed.hooks.PostToolUse } });
    assert.equal(setup(backup).preview.code, null);
    writeFileSync(backup, "{}");
    assert.throws(() => setup(backup));
  });

  test("D1 " + product + " MCP 設定の構文、重複、他ツールの追加と変更された定義を確認する", t => {
    const { data } = gitLab(t);
    const claude = product === "claude";
    const file = join(data, claude ? "mcp.json" : "config.toml");
    const setup = (remove?: string) => integration(product, "mcp", file, join(data, "試験.sqlite"), remove);
    const original = claude ? JSON.stringify({ mcpServers: { other: { command: secret } } }) :
      '# コメント' + "\r\n[mcp_servers.other]\r\ncommand = " + JSON.stringify(secret) + "\r\n";
    writeFileSync(file, original);
    const plan = setup();
    assert.ok(!JSON.stringify(plan.preview).includes(secret));
    const backup = join(data, plan.apply(plan.preview.code!));
    assert.equal(setup().preview.code, null);
    const text = readFileSync(file, "utf8");
    assert.ok(text.includes(secret));
    writeFileSync(file, text.replace("progress", "custom"));
    assert.equal(setup(backup).preview.code, null);
    const added = claude ? JSON.stringify({ ...JSON.parse(text), later: 3 }) : text + "\n[other]\nlater = 3\n";
    writeFileSync(file, added);
    const undo = setup(backup);
    undo.apply(undo.preview.code!);
    const result = readFileSync(file, "utf8");
    if (claude) assert.deepEqual(JSON.parse(result), { ...JSON.parse(original), later: 3 });
    else assert.deepEqual(parse(result), parse(original + "\n[other]\nlater = 3\n"));
    writeFileSync(file, claude ? '{"x":1,"x":2}' : 'x=1\nx=2');
    assert.throws(() => setup());
    writeFileSync(file, claude ? '{"mcpServers":{"board":{"command":"別"}}}' : '[mcp_servers.board]\ncommand="別"');
    assert.equal(setup().preview.code, null);
  });
}

test("D1 CLI の確認番号による新規作成と解除、リポジトリ内・無効な構文は拒否する", t => {
  const { data, env, linked } = gitLab(t);
  const file = join(data, "新規.json");
  const run = (...args: string[]) => spawnSync(process.execPath, [
    join(import.meta.dirname, "../src/activity/install-cli.ts"), "codex", "--hooks", file, ...args,
  ], { env, windowsHide: true, encoding: "utf8" });
  const confirm = (...args: string[]) => {
    const preview = run(...args);
    assert.equal(preview.status, 0);
    const code = /--apply ([0-9a-f]+)/.exec(preview.stdout)![1]!;
    const result = run(...args, "--apply", code);
    assert.equal(result.status, 0);
    return result.stdout;
  };
  assert.equal(run().status, 0);
  assert.ok(!existsSync(file));
  confirm();
  const backup = readdirSync(data).find(name => name.endsWith(".bak"))!;
  confirm("--remove", join(data, backup));
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), {});
  writeFileSync(file, secret);
  const bad = run();
  assert.equal(bad.status, 1);
  assert.ok(!(bad.stdout + bad.stderr).includes(secret));
  assert.throws(() => integration("codex", "hooks", join(linked, "設定.json"), join(data, "例.sqlite")));
});
