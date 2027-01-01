import { isDeepStrictEqual } from "node:util";
import { parse as toml } from "smol-toml";
import type { Source } from "../contracts.ts";
import { localPath } from "../git/storage.ts";
import { editSetting, jsonSettings } from "./settings-json.ts";
import { additions, progressServer } from "./setup.ts";

// 旧版が生成した形だけを対象にする。設定から読んだコマンドは実行しない。
function oldNode(path: unknown): path is string {
  return typeof path === "string" && localPath(path) && /[\\/]node\.exe$/i.test(path);
}

// 移動前のファイルが既に消えていても、同じ runtime 内の同梱ペアだけを識別する。
function bundled(exe: string, script: string) {
  const path = exe.replaceAll("\\", "/");
  return localPath(path) && !/["$%\x60\r\n]/.test(path) && path.endsWith("/runtime/board-node.exe") &&
    script.replaceAll("\\", "/") === path.slice(0, -"board-node.exe".length) + "helper.mjs";
}

function hooks(product: Source, text: string, helper: string, root: string, remove: boolean) {
  const current = jsonSettings(text);
  const expected = additions(product, root, {}, helper).append;
  type Group = { hooks: { command?: string }[] };
  let previous: string | undefined;
  const moved: string[] = [];
  let windows = false;
  for (const [event, groups] of Object.entries<Group[]>(current.hooks ?? {})) {
    const matches = groups.filter(g => g.hooks.some(h =>
      /\/(?:activity\/hook\.ts|helper\.mjs)\b/i.test(h.command?.replaceAll("\\", "/") ?? "")));
    if (!matches.length) continue;
    const group = matches[0], sample = expected[event]?.[0];
    if (!group || matches.length !== 1 || !sample) throw new Error();
    if (isDeepStrictEqual(group, sample)) {
      windows = true;
      continue;
    }
    const command = group.hooks[0]?.command;
    if (!command || (previous && previous !== command) ||
        !isDeepStrictEqual(group, { ...sample, hooks: [{ ...sample.hooks[0], command }] })) throw new Error();
    previous = command;
    const relocated = /^& "([^"]+)" "([^"]+)" "hook" "(codex|claude)"$/.exec(command);
    const path = ["hooks", event, groups.indexOf(group)];
    if (relocated && relocated[3] === product && bundled(relocated[1]!, relocated[2]!)) {
      moved.push(event);
      // 他のフックとの実行順を保つ。解除用の控えからは旧コマンドを除く。
      text = remove ? editSetting(text, path, undefined) :
        editSetting(text, [...path, "hooks", 0, "command"], sample.hooks[0]!.command);
      continue;
    }
    const old =
      /^& "([^"]+)" "([^"]+\/src\/activity\/hook\.ts)" "(codex|claude)" "([^"]+\.hooks)"$/.exec(command);
    if (!old || !oldNode(old[1]) || !localPath(old[2]!) || old[3] !== product || !localPath(old[4]!)) throw new Error();
    text = editSetting(text, path, undefined);
  }
  if (windows && previous) throw new Error();
  return { text, moved };
}

function server(product: Source, text: string, helper: string, remove: boolean) {
  const claude = product === "claude";
  const config = claude ? jsonSettings(text) : toml(text);
  const servers = claude ? config.mcpServers : config.mcp_servers;
  const board = servers?.board;
  const moved: string[] = [];
  if (!board || typeof board.command !== "string" || !Array.isArray(board.args)) return { text, moved };
  const args = board.args;
  const current = { ...(claude && { type: "stdio" }), ...progressServer(product, "", helper) };
  if (isDeepStrictEqual({ ...board }, current)) return { text, moved };
  if (typeof args[1] === "string" && bundled(board.command, args[1])) {
    const expected = { ...current, command: board.command, args: current.args.with(1, args[1]) };
    if (!isDeepStrictEqual({ ...board }, expected)) throw new Error();
    moved.push(claude ? "mcpServers.board" : "mcp_servers.board");
  } else if (!oldNode(board.command)) return { text, moved };
  else if (args.length !== 6 || args.some((a: unknown) => typeof a !== "string") ||
    args[0] !== "--disable-warning=ExperimentalWarning" || !localPath(args[1]) ||
    !/\/src\/progress\/cli\.ts$/i.test(args[1].replaceAll("\\", "/")) ||
    args[2] !== product || args[3] !== "mcp" || args[4] !== "--db" || !localPath(args[5]) ||
    !isDeepStrictEqual({ ...board }, { ...(claude && { type: "stdio" }), command: board.command, args })) throw new Error();
  const replacement = moved.length && !remove ? current : undefined;
  if (claude) return { text: editSetting(text, ["mcpServers", "board"], replacement), moved };
  // TOML は自動生成した節だけを外し、前後の節・コメント・追加キーを巻き込まない。
  const block = (s: typeof current) => ("[mcp_servers.board]\ncommand = " + JSON.stringify(s.command) +
    "\nargs = " + JSON.stringify(s.args)).replaceAll("\n", text.includes("\r\n") ? "\r\n" : "\n");
  const parts = text.split(block(board));
  if (parts.length !== 2 || (parts[0] && !parts[0].endsWith("\n")) ||
      (parts[1] && !/^\r?\n/.test(parts[1]))) throw new Error();
  const next = parts.join(replacement ? block(replacement) : "");
  if (replacement) Object.assign(servers.board, replacement);
  else delete servers.board;
  const after = toml(next);
  if (!Object.keys(servers).length && !after.mcp_servers) delete config.mcp_servers;
  if (!isDeepStrictEqual(config, after)) throw new Error();
  return { text: next, moved };
}

export function legacySettings(product: Source, kind: "hooks" | "mcp", text: string, helper: string, target: string, remove = false) {
  return kind === "hooks" ? hooks(product, text, helper, target, remove) : server(product, text, helper, remove);
}
