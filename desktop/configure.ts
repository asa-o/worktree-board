import { join } from "node:path";
import { createInterface } from "node:readline";
import { desktopPlan } from "../src/activity/desktop.ts";
import { boardFile } from "../src/git/storage.ts";

const reply = (type: "confirm" | "notice", message: string) =>
  process.stdout.write(type + " " + Buffer.from(message).toString("base64") + "\n");

try {
  const [, , product, kind, mode] = process.argv;
  const { LOCALAPPDATA, USERPROFILE, CODEX_HOME, CLAUDE_CONFIG_DIR } = process.env;
  if (process.stdin.isTTY || process.stdout.isTTY || process.argv.length !== 5 || !LOCALAPPDATA || !USERPROFILE ||
      (product !== "codex" && product !== "claude") || (kind !== "hooks" && kind !== "mcp") ||
      (mode !== "add" && mode !== "remove")) throw new Error();
  const plan = desktopPlan({ profile: USERPROFILE, ...(CODEX_HOME !== undefined && { codex: CODEX_HOME }),
    ...(CLAUDE_CONFIG_DIR !== undefined && { claude: CLAUDE_CONFIG_DIR }) }, product, kind, mode === "remove",
    boardFile(), join(import.meta.dirname, "../../worktree-board-bridge.exe"));
  if (!plan.apply) reply("notice", plan.message);
  else {
    const lines = createInterface({ input: process.stdin });
    try {
      reply("confirm", plan.message);
      const answer = await lines[Symbol.asyncIterator]().next();
      if (answer.value === "apply") reply("notice", plan.apply());
    } finally { lines.close(); }
  }
} catch {
  reply("notice", "変更できません。ボードの起動、製品の設定元、独立した MCP 設定や控えの有無、確認後の変更を確認してください。");
} finally { process.stdin.destroy(); }
