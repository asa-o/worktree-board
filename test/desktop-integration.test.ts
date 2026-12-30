import { randomBytes } from "node:crypto";
import { permissionStore, serializeKey } from "../src/board/permissions.ts";
import { removeConnections } from "../src/board/remove.ts";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { desktopPlan } from "../src/activity/desktop.ts";
import { gitLab } from "./git-lab.ts";

test("T14 製品のホームがあるときだけ対象を選び、確認後に設定元が変われば中断する", t => {
  const { data } = gitLab(t);
  const profile = join(data, "利用者");
  const bridge = join(data, "worktree-board-bridge.exe");
  const db = join(data, "board.sqlite");
  mkdirSync(profile);
  writeFileSync(bridge, "");
  writeFileSync(db, "");
  const codex = join(profile, ".codex");
  const claude = join(profile, ".claude");
  const draft = (product: "codex" | "claude", kind: "hooks" | "mcp", remove = false) =>
    desktopPlan({ profile }, product, kind, remove, db, bridge);
  for (const product of ["codex", "claude"] as const) {
    assert.throws(() => draft(product, "hooks"));
    assert.throws(() => draft(product, "mcp"));
  }
  mkdirSync(codex);
  const first = draft("codex", "hooks");
  const hooks = join(codex, "hooks.json");
  assert.ok(first.message.includes(hooks));
  assert.deepEqual(readdirSync(codex), []);
  assert.throws(() => draft("claude", "hooks"));
  writeFileSync(hooks, '{"disableAllHooks":true}');
  assert.throws(() => first.apply!());
  assert.deepEqual(readdirSync(codex), ["hooks.json"]);
  const blocked = draft("codex", "hooks");
  assert.match(blocked.message, /無効化/);
  assert.match(blocked.apply!(), /確認待ち/);
  assert.equal(draft("codex", "hooks").apply, undefined);
  const current = JSON.parse(readFileSync(hooks, "utf8"));
  current.hooks.Stop[0].hooks[0].timeout = 15;
  writeFileSync(hooks, JSON.stringify(current));
  const undo = draft("codex", "hooks", true);
  assert.match(undo.message, /保持　Stop/);
  assert.match(undo.apply!(), /解除/);
  assert.deepEqual(JSON.parse(readFileSync(hooks, "utf8")), { disableAllHooks: true, hooks: { Stop: current.hooks.Stop } });

  mkdirSync(claude);
  assert.throws(() => draft("claude", "mcp"));
  const user = join(profile, ".claude.json");
  const input = JSON.stringify({ other: "existing-private" });
  writeFileSync(user, input);
  const plan = draft("claude", "mcp");
  assert.ok(!plan.message.includes("existing-private"));
  const separate = join(claude, "worktree-board-mcp.json");
  writeFileSync(separate, "{}");
  assert.throws(() => plan.apply!());
  assert.equal(readFileSync(user, "utf8"), input);
  assert.throws(() => draft("claude", "mcp"));
  assert.equal(readFileSync(separate, "utf8"), "{}");
  assert.ok(!existsSync(join(claude, "settings.json")));
});

test("T14 製品別の指定ホームに限り、別設定・資格・他の MCP を保持する", t => {
  const { data } = gitLab(t);
  const homes = { profile: data, codex: join(data, "指定 Codex"), claude: join(data, "指定 Claude") };
  const bridge = join(data, "worktree-board-bridge.exe");
  const db = join(data, "board.sqlite");
  writeFileSync(bridge, "");
  writeFileSync(db, "");
  mkdirSync(homes.codex);
  mkdirSync(homes.claude);
  const user = join(homes.claude, ".claude.json");
  const other = { mcpServers: { peer: { command: "peer" } }, account: "fictional-only" };
  writeFileSync(user, JSON.stringify(other));
  for (const product of ["codex", "claude"] as const) {
    for (const kind of ["hooks", "mcp"] as const) {
      const draft = (remove: boolean) => desktopPlan(homes, product, kind, remove, db, bridge);
      const add = draft(false);
      assert.ok(add.message.includes(homes[product]));
      assert.ok(!add.message.includes("fictional-only"));
      assert.match(add.apply!(), /確認待ち/);
      assert.equal(draft(false).apply, undefined);
      if (product === "claude" && kind === "mcp") {
        assert.equal(JSON.parse(readFileSync(user, "utf8")).mcpServers.board.command, bridge);
      }
      assert.match(draft(true).apply!(), /解除/);
    }
  }
  assert.equal(readFileSync(user, "utf8"), JSON.stringify(other));
  const file = join(homes.codex, "config.toml");
  writeFileSync(file, '[mcp_servers.board]\ncommand = "existing"\n');
  const existing = desktopPlan(homes, "codex", "mcp", false, db, bridge);
  assert.match(existing.message, /重複/);
  assert.equal(existing.apply, undefined);
  assert.throws(() => desktopPlan({ ...homes, codex: "relative" }, "codex", "hooks", false, db, bridge));
});

test("T15 解除では同じ保存先とサイトの許可を失効し、自分の変更していない定義だけを外す",
  { skip: process.platform !== "win32" }, t => {
    const { data } = gitLab(t);
    const file = join(data, "board.sqlite");
    const bridge = join(data, "worktree-board-bridge.exe");
    writeFileSync(file, "db");
    writeFileSync(bridge, "");
    const homes = { profile: data, codex: join(data, "codex") };
    mkdirSync(homes.codex);
    const hooks = join(homes.codex, "hooks.json");
    const add = desktopPlan(homes, "codex", "hooks", false, file, bridge);
    add.apply!();
    const installed = JSON.parse(readFileSync(hooks, "utf8"));
    installed.hooks.Stop[0].hooks[0].timeout = 7;
    installed.note = "後から追加";
    writeFileSync(hooks, JSON.stringify(installed));
    const site = "https://board.example.com";
    const other = "https://another.example.com";
    for (const origin of [site, other]) {
      const access = permissionStore(file, origin, data);
      access.save(47001, [{ id: randomBytes(32).toString("base64url"), client: serializeKey(access.key) }]);
    }
    assert.equal(removeConnections(data, site, file, bridge, homes), 1);
    assert.equal(permissionStore(file, site, data).permits.length, 0);
    assert.equal(permissionStore(file, other, data).permits.length, 1);
    assert.deepEqual(JSON.parse(readFileSync(hooks, "utf8")), { hooks: { Stop: installed.hooks.Stop }, note: "後から追加" });
    assert.equal(removeConnections(data, site, file, bridge, homes), 0);
    assert.equal(readFileSync(file, "utf8"), "db");
  });
