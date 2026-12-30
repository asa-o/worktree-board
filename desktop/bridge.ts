import { savedLocation } from "../src/board/migration.ts";
import { statSync } from "node:fs";
import { pinGit } from "../src/git/read.ts";
import { boardFile, databasePath } from "../src/git/storage.ts";

const [, , product, action] = process.argv;
try {
  if (!process.env.LOCALAPPDATA || process.argv.length !== 4 || (product !== "codex" && product !== "claude")) {
    throw new Error();
  }
  const file = databasePath(savedLocation(process.env.LOCALAPPDATA)?.file ?? boardFile(), [], true);
  if (!statSync(file).isFile()) throw new Error();
  if (action === "hook") {
    process.argv.splice(2, 2, product, file + ".hooks");
    await import("../src/activity/hook.ts");
  } else if (action === "mcp") {
    await pinGit();
    process.argv.splice(2, 2, product, "mcp", "--db", file);
    await import("../src/progress/cli.ts");
  } else throw new Error();
} catch {
  // フックでは製品の作業を止めない。MCP は起動失敗を呼び出し元に伝える。
  process.exitCode = action === "hook" ? 0 : 1;
}
