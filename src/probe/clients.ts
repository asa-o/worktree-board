import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, readFileSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { channel, controlCodex, initialize, interruptClaude } from "./control.ts";
import type { endpoint, Scenario } from "./endpoint.ts";
import type { Source } from "../contracts.ts";
import { isDeepStrictEqual } from "node:util";
import { integration } from "../activity/install.ts";
import { handler as boardHandler, progressServer } from "../activity/setup.ts";
import type { Lab } from "./lab.ts";
import { hookNames, ProbeError } from "./layout.ts";

const quote = JSON.stringify;
const report = join(import.meta.dirname, "report.ts");
const mcpArgs = (lab: Lab) => [report, "mcp", lab.root];

function command(product: Source) {
  const binary = product === "claude" ? process.env.WTB_CLAUDE_BIN : process.env.WTB_CODEX_BIN;
  if (binary) return [resolve(binary)];
  const claude = join(homedir(), ".local", "bin", process.platform === "win32" ? "claude.exe" : "claude");
  if (product === "claude") return [existsSync(claude) ? claude : "claude"];
  const npm = join(dirname(process.execPath), "node_modules", "@openai", "codex", "bin", "codex.js");
  return existsSync(npm) ? [process.execPath, npm] : ["codex"];
}

function hooks(product: Source, lab: Lab, activity?: string, progress = false) {
  const args = [join(import.meta.dirname, "hook.ts"), product, lab.root];
  if (args.some(arg => /["$%\x60\r\n]/.test(arg))) throw new ProbeError("試験用パスを引用できません");
  const command = "node " + args.map(s => quote(s.replaceAll("\\", "/"))).join(" ");
  const handler = {
    type: "command", command: command + (progress ? " observe" : ""), timeout: 3,
    ...(product === "claude" && process.platform === "win32" ? { shell: "powershell" } : {}),
  };
  const peer = { ...handler, command: command + " peer" };
  const settings = Object.fromEntries(hookNames(product).map(name => [
    name, [{ hooks: name === "UserPromptSubmit" ? [peer, handler] : [handler] }],
  ]));
  const commands = [handler.command, peer.command];
  let count = hookNames(product).length + 1;
  const file = join(product === "claude" ? lab.env.CLAUDE_CONFIG_DIR : lab.env.CODEX_HOME,
    product === "claude" ? "settings.json" : "hooks.json");
  writeFileSync(file, quote({ hooks: settings }));
  if (!activity) return { file, commands, count };
  if (!activity.endsWith(".hooks")) throw new ProbeError("試験用の保存先を確認できません");
  const db = activity.slice(0, -6);
  const plan = integration(product, "hooks", file, db, undefined, lab.bridge);
  const backup = join(dirname(file), plan.apply(plan.preview.code!));
  commands.push(boardHandler(product, activity, lab.bridge).command);
  count += plan.preview.changed.length;
  return { file, commands, count, remove() {
    const undo = integration(product, "hooks", file, db, backup, lab.bridge);
    undo.apply(undo.preview.code!);
    if (!isDeepStrictEqual(JSON.parse(readFileSync(file, "utf8")), { hooks: settings })) {
      throw new ProbeError("解除後のフック設定が一致しません");
    }
    return true;
  } };
}

function codexConfig(lab: Lab, base: string, scenario: Scenario, file?: string) {
  const server = file ? progressServer("codex", file, lab.bridge) : { command: process.execPath, args: mcpArgs(lab) };
  const config = join(lab.env.CODEX_HOME, "config.toml");
  writeFileSync(config, [
    'model_provider = "probe"', 'model = ' + quote(scenario === "async-question" ? "gpt-6-sol" : "gpt-5.4"),
    'approval_policy = "never"', 'sandbox_mode = "workspace-write"',
    ...(scenario === "question" ? ["[features]", "default_mode_request_user_input = true"] : []),
    ...(scenario === "async-question" ? ["[features]", "send_message_to_user_async = true"] : []),
    '[model_providers.probe]', 'name = "probe"', 'wire_api = "responses"', 'base_url = ' + quote(base),
    "requires_openai_auth = false", "request_max_retries = 0", "stream_max_retries = 0",
    ...(scenario === "unsupported" ? [] : [
      '[mcp_servers.board]', 'command = ' + quote(server.command),
      'args = ' + quote(server.args),
      ...(file ? ['[mcp_servers.board.tools.board_context]', 'approval_mode = "approve"'] : []),
      '[mcp_servers.board.tools.board_report]', 'approval_mode = ' + quote(scenario === "denied" ? "prompt" : "approve"),
    ]),
    '[analytics]', 'enabled = false', '[windows]', 'sandbox = "unelevated"', '',
  ].join("\n"));
  return config;
}

type Hook = { sourcePath: string; command: string; key: string; currentHash: string; trustStatus: string };

async function listHooks(bin: string[], lab: Lab): Promise<Hook[]> {
  const child = spawn(bin[0]!, [...bin.slice(1), "app-server", "--stdio"], {
    cwd: lab.cwd, env: lab.env, windowsHide: true, timeout: 10000,
  });
  const closed = new Promise<void>(done => child.on("close", () => done()).on("error", () => done()));
  const io = channel(child);
  const { lines, send } = io;
  initialize(io);
  try {
    for await (const line of lines) {
      const msg = JSON.parse(line);
      if (msg.error) break;
      if (msg.id === 1) {
        send({ method: "initialized" });
        send({ method: "hooks/list", id: 2, params: { cwds: [lab.cwd] } });
      }
      if (msg.id === 2) return msg.result.data[0].hooks;
    }
    throw new ProbeError("フック一覧を取得できません");
  } finally {
    child.stdin.end();
    await closed;
  }
}

export async function probe(product: Source, lab: Lab, api: Awaited<ReturnType<typeof endpoint>>, scenario: Scenario,
  activity?: string, file?: string) {
  const bin = command(product);
  const options = { cwd: scenario === "denied" ? lab.main : lab.cwd, env: lab.env, windowsHide: true };
  const version = spawnSync(bin[0]!, [...bin.slice(1), "--version"], { ...options, timeout: 8000, encoding: "utf8" });
  if (version.status !== 0) throw new ProbeError("CLI を起動できません");
  const definitions = hooks(product, lab, activity, !!file);
  const args: string[] = [];
  const prompt = "接続を試験します。";
  const interrupt = scenario === "interrupt";
  const interactive = interrupt || (product === "codex" && (scenario === "question" || scenario === "async-question"));
  if (product === "claude") {
    const mcpServers = scenario === "unsupported" ? {} : {
      board: { type: "stdio", ...file ? progressServer(product, file, lab.bridge) : { command: process.execPath, args: mcpArgs(lab) } },
    };
    Object.assign(options.env, { ANTHROPIC_BASE_URL: api.base, ANTHROPIC_API_KEY: "local-test", ENABLE_TOOL_SEARCH: "false" });
    args.push("-p", "--no-session-persistence", "--setting-sources", "user", "--strict-mcp-config",
      "--mcp-config", quote({ mcpServers }), "--model", "claude-sonnet-4-6", "--permission-mode", "dontAsk");
    if (scenario !== "denied") args.push("--allowedTools", "mcp__board__board_report");
    if (file) args.push("--allowedTools", "mcp__board__board_context");
    if (scenario === "normal" && !file) args.push("--allowedTools", "Write", "Read");
    if (scenario === "move") args.push("--add-dir", lab.main, "--allowedTools", "Bash(cd:*)");
    if (interrupt) args.push("--input-format", "stream-json", "--output-format", "stream-json", "--verbose");
    else args.push("--", prompt);
  } else {
    const config = codexConfig(lab, api.base, scenario, file);
    const entries = await listHooks(bin, lab);
    if (entries.length !== definitions.count || entries.some(entry =>
      resolve(entry.sourcePath) !== definitions.file || !definitions.commands.includes(entry.command) ||
      entry.trustStatus !== "untrusted")) {
      throw new ProbeError("試験用のフックと一致しません");
    }
    // 一時ホーム内の自作コマンドに限り、この版の定義に対する信頼を設定。
    const trusted = entries.filter(e => scenario !== "untrusted" || e.command === definitions.commands[1]);
    for (const entry of trusted) {
      appendFileSync(config, "[hooks.state." + quote(entry.key) + "]\ntrusted_hash = " + quote(entry.currentHash) + "\n");
    }
    const checked = await listHooks(bin, lab);
    if (checked.length !== entries.length || checked.some(e =>
      e.trustStatus !== (trusted.some(t => t.key === e.key) ? "trusted" : "untrusted"))) {
      throw new ProbeError("フックの信頼状態が一致しません");
    }
    if (interactive) args.push("app-server", "--stdio");
    else args.push("exec", "--ephemeral", prompt);
  }

  const child = spawn(bin[0]!, [...bin.slice(1), ...args], { ...options, timeout: 45000 });
  const closed = new Promise<number | null>(done => child.on("close", done).on("error", () => done(null)));
  let replied = false;
  if (interactive) {
    try {
      replied = product === "claude" ? await interruptClaude(channel(child), api.firstRequest) :
        await controlCodex(channel(child), api, lab, scenario);
    } finally {
      child.stdin.end();
    }
  } else {
    child.stdin.end();
    child.stderr.resume();
    child.stdout.setEncoding("utf8").on("data", (part: string) => { replied ||= part.includes("試験終了"); });
  }
  return { version: version.stdout.match(/\d+\.\d+\.\d+/)?.[0], code: await closed, replied,
    removed: definitions.remove?.() };
}
