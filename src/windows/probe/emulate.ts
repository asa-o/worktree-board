import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { delimiter, dirname, join, resolve } from "node:path";
import { build } from "esbuild";
import { demo } from "../../cloud-contract/environment.ts";

// 実設定も Functions も読まず、新規作成した空の作業領域で Auth と Firestore だけ起動する。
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
copyFileSync(join(import.meta.dirname, "firestore.rules"), join(cwd, "firestore.rules"));
copyFileSync(resolve("src-tauri/runtime/board-node.exe"), join(cwd, "board-node.exe"));
await build({ entryPoints: [join(import.meta.dirname, "sdk.ts")], outfile: join(cwd, "test.cjs"),
  bundle: true, format: "cjs", platform: "node", target: "node24" });
execFileSync(process.execPath, [cli, "emulators:exec", "--project", demo, "--only", "auth,firestore",
  "board-node.exe --test test.cjs"], { cwd, env, stdio: "inherit", windowsHide: true, timeout: 90000 });
