import { isDeepStrictEqual } from "node:util";
import { parse as toml } from "smol-toml";
import type { Source } from "../contracts.ts";
import { localPath } from "../git/storage.ts";
import { editSetting, jsonSettings } from "./settings-json.ts";
import { additions } from "./setup.ts";

// 旧版が生成した形だけを対象にする。設定から読んだコマンドは実行しない。
function oldNode(path: unknown): path is string {
  return typeof path === "string" && localPath(path) && /[\\/]node\.exe$/i.test(path);
}

function hooks(product: Source, text: string, helper: string, root: string) {
  const current = jsonSettings(text);
  const expected = additions(product, root, {}, helper).append;
  type Group = { hooks: { command?: string }[] };
  let previous: string | undefined;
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
    const old = typeof command === "string" &&
      /^& "([^"]+)" "([^"]+\/src\/activity\/hook\.ts)" "(codex|claude)" "([^"]+\.hooks)"$/.exec(command);
    if (!command || !old || !oldNode(old[1]) || !localPath(old[2]!) || old[3] !== product || !localPath(old[4]!) ||
        (previous && previous !== command) ||
        !isDeepStrictEqual(group, { ...sample, hooks: [{ ...sample.hooks[0], command }] })) throw new Error();
    previous = command;
    text = editSetting(text, ["hooks", event, groups.indexOf(group)], undefined);
  }
  if (windows && previous) throw new Error();
  return text;
}

function server(product: Source, text: string) {
  const claude = product === "claude";
  const config = claude ? jsonSettings(text) : toml(text);
  const servers = claude ? config.mcpServers : config.mcp_servers;
  const board = servers?.board;
  if (!board || !oldNode(board.command)) return text;
  const args = board.args;
  if (!Array.isArray(args) || args.length !== 6 || args.some(a => typeof a !== "string") ||
      args[0] !== "--disable-warning=ExperimentalWarning" || !localPath(args[1]) ||
      !/\/src\/progress\/cli\.ts$/i.test(args[1].replaceAll("\\", "/")) ||
      args[2] !== product || args[3] !== "mcp" || args[4] !== "--db" || !localPath(args[5]) ||
      !isDeepStrictEqual({ ...board }, { ...(claude && { type: "stdio" }), command: board.command, args })) throw new Error();
  if (claude) return editSetting(text, ["mcpServers", "board"], undefined);
  // TOML は自動生成した節だけを外し、前後の節・コメント・追加キーを巻き込まない。
  const block = ("[mcp_servers.board]\ncommand = " + JSON.stringify(board.command) +
    "\nargs = " + JSON.stringify(args)).replaceAll("\n", text.includes("\r\n") ? "\r\n" : "\n");
  const parts = text.split(block);
  if (parts.length !== 2 || (parts[0] && !parts[0].endsWith("\n")) ||
      (parts[1] && !/^\r?\n/.test(parts[1]))) throw new Error();
  const next = parts.join("");
  delete servers.board;
  const after = toml(next);
  if (!Object.keys(servers).length && !after.mcp_servers) delete config.mcp_servers;
  if (!isDeepStrictEqual(config, after)) throw new Error();
  return next;
}

export function legacySettings(product: Source, kind: "hooks" | "mcp", text: string, helper: string, target: string) {
  return kind === "hooks" ? hooks(product, text, helper, target) : server(product, text);
}
