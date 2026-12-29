import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { source } from "../contracts.ts";
import { boardFile, databasePath, localPath } from "../git/storage.ts";
import { additions, progressServer } from "./setup.ts";

try {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    db: { type: "string" }, settings: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("導入差分  npm run hooks -- <claude|codex> [--db <DB>] [--settings <現在の設定.json>]");
  } else {
    const product = source.parse(positionals[0]);
    const target = product === "claude" ? "~/.claude/settings.json" : "$CODEX_HOME/hooks.json";
    if (positionals.length !== 1 || values.db === ":memory:") throw new Error();
    const file = databasePath(boardFile(values.db), [], true);
    const path = values.settings && resolve(values.settings);
    if (path && !localPath(path)) throw new Error();
    const previous = path ? JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")) : {};
    const diff = additions(product, file + ".hooks", previous);
    console.log("対象 " + (path ?? target) + (path ? "" : "（既存の定義は未照合）"));
    console.log("設定は変更しません。hooks 内の各通知の配列末尾に、表示した要素だけを追加してください。");
    if (product === "codex") console.log("config.toml の重複と /hooks での有効化・信頼状態は別途確認してください。");
    if (diff.disabled) console.log("フック全体が無効です。");
    if (diff.present.length) console.log("同一コマンドあり " + diff.present.join("、"));
    if (diff.review.length) console.log("異なる定義あり・追加保留 " + diff.review.join("、"));
    console.log(JSON.stringify(diff.append, null, 2));
    console.log("進捗用のローカル MCP の候補です。既存のサーバー名や設定との重複は別途確認してください。");
    const server = progressServer(product, file);
    if (product === "claude") console.log(JSON.stringify({ mcpServers: { board: { type: "stdio", ...server } } }, null, 2));
    else console.log("[mcp_servers.board]\ncommand = " + JSON.stringify(server.command) + "\nargs = " + JSON.stringify(server.args));
  }
} catch {
  console.error("差分を作成できません。--help、ローカルの保存先と JSON の形式を確認してください。");
  process.exitCode = 1;
}
