import { spawnSync } from "node:child_process";
import { mkdtempDisposableSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { build } from "esbuild";

// 通常のビルドや自動試験には含めない。実設定とブラウザを使うモードを明示する。
const args = process.argv.slice(2);
if (process.platform !== "win32" || args.length !== 1 || !["--check", "--login"].includes(args[0]!)) {
  console.error("Windows の設定照合は --check、Google と Firebase への実ログイン・再認証は --login を指定してください。");
  process.exitCode = 1;
} else {
  const node = resolve("src-tauri/runtime/board-node.exe");
  try {
    if (!readFileSync(process.execPath).equals(readFileSync(node))) throw new Error();
  } catch {
    console.error("先に npm run build:windows で同梱 Node を準備してください。");
    process.exit(1);
  }
  using folder = mkdtempDisposableSync(join(tmpdir(), "board-login-"));
  const outfile = join(folder.path, "login.cjs");
  await build({ entryPoints: [join(import.meta.dirname, "login.ts")], outfile,
    bundle: true, platform: "node", format: "cjs", target: "node24" });
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["SystemRoot", "LOCALAPPDATA", "APPDATA", "USERPROFILE", "TEMP", "TMP", "BOARD_ZEN_EXE"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const result = spawnSync(node, [outfile, args[0]!], {
    env, cwd: folder.path, windowsHide: true, timeout: 720000, stdio: ["ignore", "inherit", "ignore"],
  });
  if (result.status === null) console.error("実認証試験を完了できませんでした。");
  process.exitCode = result.status ?? 1;
}
