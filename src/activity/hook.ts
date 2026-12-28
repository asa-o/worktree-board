import { source } from "../contracts.ts";
import { readJson } from "../probe/input.ts";
import { receive } from "./receive.ts";

// 受信専用。承認判断、追加の指示、Stop の継続要求、入力を含むログを一切返さない。
const timeout = setTimeout(() => process.exit(0), 1800);
try {
  const product = source.safeParse(process.argv[2]);
  const root = process.argv[3];
  if (product.success && root && process.argv.length === 4) {
    const observedAt = new Date().toISOString();
    await receive(root, product.data, await readJson(process.stdin), observedAt);
  }
} catch {
  // 受信失敗でも元の処理を続ける。
} finally {
  clearTimeout(timeout);
}
