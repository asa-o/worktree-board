import { windowsFile } from "./paths.ts";

// 旧版の既定 DB やコマンドラインで渡された別の DB には接続しない。
const [, , mode, product] = process.argv;
if (process.argv.length !== 4 || (product !== "claude" && product !== "codex")) {
  process.exitCode = 1;
} else if (mode === "hook") {
  process.argv.splice(2, 2, product, windowsFile() + ".hooks");
  const { runHook } = await import("../activity/run-hook.ts");
  const { saveOutside } = await import("./outside.ts");
  await runHook(saveOutside);
} else if (mode === "mcp") {
  process.argv.splice(2, 2, product, "mcp", "--db", windowsFile());
  await import("../progress/cli.ts");
} else {
  process.exitCode = 1;
}
