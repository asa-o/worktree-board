import { planVersionCleanup } from "./versions.ts";
import { removeConnections } from "../src/board/remove.ts";
import { boardOrigin, boardTarget } from "../src/cloud-contract/environment.ts";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { desktopPlan } from "../src/activity/desktop.ts";
import { migration, newLocation, savedLocation } from "../src/board/migration.ts";
import { WriterBusy } from "../src/git/database.ts";
import { boardFile } from "../src/git/storage.ts";

const reply = (type: "confirm" | "notice", message: string) =>
  process.stdout.write(type + " " + Buffer.from(message).toString("base64") + "\n");

declare const __PERSONAL__: boolean;
declare const __BOARD_TARGET__: string;
const ready = () => process.stdout.write("ready ok\n");
async function confirm(message: string) {
  const lines = createInterface({ input: process.stdin });
  try {
    reply("confirm", message);
    return (await lines[Symbol.asyncIterator]().next()).value === "apply";
  } finally { lines.close(); }
}

async function choose(local: string) {
  if (savedLocation(local)) return ready();
  const target = JSON.parse(__BOARD_TARGET__);
  const existing = migration(local, target);
  const plan = existing ?? newLocation(local, target);
  const { file, port, config } = plan.options;
  const details = [file, "登録設定　" + (config ?? file + ".json"), "ポート　" + (port || "自動")];
  if (existing?.desktop) details.push("デスクトップの旧リンクを控えに移し、常駐版のリンクを作ります。");
  if (existing?.logon) details.push("ログオン時の旧リンクを控えに移します。自動起動は別に選択してください。");
  const text = existing ? [
    "手動起動版を終了しましたか？", ...details,
    "元の場所を引き継ぎ、変更前の控えを作ります。",
    ...(existing.shared ? ["共有設定と送信待ちのデータをそのまま引き継ぎます。"] : []),
    "この保存先で起動しますか？",
  ] : [
    "この PC に新しいボードを作成しますか？", ...details,
    "別の場所に既存の DB がある場合は「いいえ」を選び、以前のボードのリンクを確認してください。",
  ];
  if (await confirm(text.join("\n"))) {
    plan.apply(join(import.meta.dirname, "../../worktree-board.exe"));
    ready();
  }
}

try {
  const [, , product, kind, mode] = process.argv;
  const { LOCALAPPDATA, USERPROFILE, CODEX_HOME, CLAUDE_CONFIG_DIR } = process.env;
  if (process.stdin.isTTY || process.stdout.isTTY || !LOCALAPPDATA || !USERPROFILE) throw new Error();
  const homes = { profile: USERPROFILE, ...(CODEX_HOME !== undefined && { codex: CODEX_HOME }),
    ...(CLAUDE_CONFIG_DIR !== undefined && { claude: CLAUDE_CONFIG_DIR }) };
  const bridge = join(import.meta.dirname, "../../worktree-board-bridge.exe");
  if (product === "location" && process.argv.length === 3) await choose(LOCALAPPDATA);
  else if (product === "uninstall" && process.argv.length === 3) {
    const options = savedLocation(LOCALAPPDATA);
    const target = boardTarget.parse(JSON.parse(__BOARD_TARGET__));
    const clean = __PERSONAL__ ? planVersionCleanup(import.meta.dirname, true) : undefined;
    if (options) removeConnections(LOCALAPPDATA, boardOrigin(target.boardDomain), options.file, bridge, homes);
    clean?.();
  } else {
    if (process.argv.length !== 5 || (product !== "codex" && product !== "claude") ||
        (kind !== "hooks" && kind !== "mcp") || (mode !== "add" && mode !== "remove")) throw new Error();
    const plan = desktopPlan(homes, product, kind, mode === "remove", savedLocation(LOCALAPPDATA)?.file ?? boardFile(), bridge);
    if (!plan.apply) reply("notice", plan.message);
    else if (await confirm(plan.message)) reply("notice", plan.apply());
  }
} catch (error) {
  if (process.argv[2] === "uninstall") process.exitCode = 1;
  else if (process.argv[2] === "location") reply("notice", error instanceof WriterBusy ?
    "同じボードが使用中です。手動起動版を通常終了してからもう一度開いてください。" :
    "保存先を確認できません。以前のリンク、DB、接続先と控えの保存場所を確認してください。");
  else reply("notice", "変更できません。ボードの起動、製品の設定元、独立した MCP 設定や控えの有無、確認後の変更を確認してください。");
} finally { process.stdin.destroy(); }
