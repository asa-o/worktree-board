import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { build } from "esbuild";
import { demo } from "../../cloud-contract/environment.ts";

// 実設定も Functions も読まず、新規作成した空の作業領域で Auth と Firestore だけ起動する。
const sharing = process.argv[2] === "--sharing";
if (process.argv.length !== (sharing ? 3 : 2)) throw new Error("試験の指定が正しくありません。");
using folder = mkdtempDisposableSync(join(tmpdir(), "board-sdk-"));
const cwd = folder.path;
const cli = join(dirname(process.execPath), "node_modules/firebase-tools/lib/bin/firebase.js");
const home = join(cwd, "user");
mkdirSync(home);
const env: NodeJS.ProcessEnv = {};
for (const key of ["SystemRoot", "ComSpec", "PATHEXT", "Path", "JAVA_HOME", "TEMP", "TMP"]) env[key] = process.env[key];
if (env.JAVA_HOME) env.Path = join(env.JAVA_HOME, "bin") + delimiter + env.Path;
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
  CI: "true", FIREBASE_CLI_DISABLE_UPDATE_CHECK: "1", GCLOUD_PROJECT: demo,
  FIREBASE_EMULATORS_PATH: join(homedir(), ".cache/firebase/emulators") });
writeFileSync(join(cwd, "firebase.json"), JSON.stringify({
  firestore: { rules: "firestore.rules" },
  emulators: {
    auth: { host: "127.0.0.1", port: 19099 }, firestore: { host: "127.0.0.1", port: 18080 },
    hub: { host: "127.0.0.1", port: 14400 }, logging: { host: "127.0.0.1", port: 14500 },
    ui: { enabled: false }, singleProjectMode: true,
  },
}));
copyFileSync(sharing ? resolve("firebase/windows.rules") : join(import.meta.dirname, "firestore.rules"), join(cwd, "firestore.rules"));
copyFileSync(resolve("src-tauri/runtime/board-node.exe"), join(cwd, "board-node.exe"));
await build({ entryPoints: [join(import.meta.dirname, sharing ? "sharing.ts" : "sdk.ts")], outfile: join(cwd, "test.cjs"),
  bundle: true, format: "cjs", platform: "node", target: "node24" });
// 管理 SDK の検査は配布物やクライアントのバンドルに含めず、別の試験プロセスから実行する。
if (sharing) {
  const tests = ["windows-sharing", "windows-enrollment"].map(name =>
    "import " + JSON.stringify(pathToFileURL(resolve("test/" + name + ".emulator.ts")).href) + ";\n");
  writeFileSync(join(cwd, "server.test.mjs"), tests.join(""));
}
execFileSync(process.execPath, [cli, "emulators:exec", "--project", demo, "--only", "auth,firestore",
  sharing ? "board-node.exe --test --test-reporter=tap --test-concurrency=1 test.cjs server.test.mjs" : "board-node.exe --test test.cjs"],
  { cwd, env, stdio: "inherit", windowsHide: true, timeout: sharing ? 300000 : 90000 });
