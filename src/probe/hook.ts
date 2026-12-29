import { randomUUID } from "node:crypto";
import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { readJson } from "./input.ts";
import { fields, hookNames, isLab, locate } from "./layout.ts";

async function observe() {
  const started = performance.now();
  const [product, root, role] = process.argv.slice(2);
  if (!root || !isLab(root) || (product !== "claude" && product !== "codex")) return;
  const input = await readJson(process.stdin);
  if (!input || typeof input !== "object" || !("cwd" in input) || !("hook_event_name" in input)) return;
  const name = input.hook_event_name;
  if (typeof name !== "string" || !hookNames(product).includes(name)) return;
  const tree = locate(root, input.cwd);
  if (!tree) return;

  if (role === "peer") {
    // 比較用の既存フック。観測先が停止していても独立して動く。
    appendFileSync(join(root, "peer"), "1");
    return;
  }

  const keys = Object.fromEntries(fields.map(key => [key, Object.hasOwn(input, key)]));
  const elapsedMs = Math.round((performance.now() - started) * 100) / 100;
  appendFileSync(join(root, "data", tree + ".jsonl"), JSON.stringify({ name, keys, elapsedMs }) + "\n");

  if (role !== "observe" && name === "UserPromptSubmit" && "prompt" in input && typeof input.prompt === "string" && "session_id" in input &&
      typeof input.session_id === "string" && input.session_id.length > 0) {
    // 入力のどの値も埋め込まない。追加指示だけを経由する試験用の参照。
    const additionalContext = "接続試験用の board_report を1回送信してください。turnRef=turn_" + randomUUID();
    process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: name, additionalContext } }));
  }
}

const timeout = setTimeout(() => process.exit(0), 1500);
process.stdout.on("error", () => process.exit(0));
try {
  await observe();
} catch {
  // 読み書きできない場合も権限判断・依頼・応答終了を妨げない。
} finally {
  clearTimeout(timeout);
}
