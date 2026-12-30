import { execFileSync } from "node:child_process";
import { cpSync, mkdirSync, readFileSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { homedir } from "node:os";
import { inspectArchive } from "./windows.ts";
import { demo } from "../src/cloud-contract/environment.ts";
import { origin, uid } from "./test/demo.ts";

// 専用の空ディレクトリに公開用コードと架空値だけを配置。CLI のログイン情報・.env は引き継がない。
const cli = join(dirname(process.execPath), "node_modules/firebase-tools/lib/bin/firebase.js");
const base = resolve("firebase/functions/.local");
mkdirSync(base, { recursive: true });
const cwd = mkdtempSync(join(base, "emulator-"));
const home = join(cwd, "user");
const env: NodeJS.ProcessEnv = {};
for (const k of ["SystemRoot", "ComSpec", "PATHEXT", "Path", "JAVA_HOME", "TEMP", "TMP"]) env[k] = process.env[k];
if (env.JAVA_HOME) env.Path = join(env.JAVA_HOME, "bin") + delimiter + env.Path;
Object.assign(env, { HOME: home, USERPROFILE: home, APPDATA: home, LOCALAPPDATA: home, XDG_CONFIG_HOME: home,
  CI: "true", FIREBASE_CLI_DISABLE_UPDATE_CHECK: "1", GCLOUD_PROJECT: demo,
  FIREBASE_EMULATORS_PATH: join(homedir(), ".cache/firebase/emulators") });
try {
  mkdirSync(home);
  for (const item of ["firebase.json", "firestore.rules", "firestore.indexes.json", "functions/package.json", "functions/lib"]) {
    cpSync(join("firebase", item), join(cwd, item), { recursive: true });
  }
  cpSync("firebase/hosting/dist", join(cwd, "hosting/dist"), { recursive: true });
  // 試験版を指定したときだけ、今回のローカル Hosting に初回取得用の一式を置く。
  if (process.argv[2] === "--browser" && process.argv[3]) {
    if (!/^w[35]-[A-Za-z0-9_-]{6}$/.test(process.argv[3])) throw new Error();
    const dist = join(cwd, "hosting/dist");
    if (process.argv[3].startsWith("w5-")) {
      const latest = inspectArchive(resolve("desktop/out", process.argv[3]), {
        projectId: "fictional-board", region: "asia-northeast1", boardDomain: "board.example.com",
      }, "test", dist);
      // 署名済み本体・版・パスを維持して、取得用のオリジンだけをエミュレーターに置き換える。
      const platform = latest.platforms["windows-x86_64"];
      platform.url = origin + new URL(platform.url).pathname;
      writeFileSync(join(dist, "updates/stable/latest.json"), JSON.stringify(latest));
    } else {
      const input = resolve("desktop/out", process.argv[3], "input/0.0.1/BoardProbe-x64.exe");
      const path = "/downloads/0.0.1/WorktreeBoard-x64-setup.exe";
      mkdirSync(join(dist, "updates/stable"), { recursive: true });
      cpSync(input, join(dist, path));
      cpSync(input + ".sig", join(dist, path + ".sig"));
      const signature = readFileSync(input + ".sig", "utf8").trim();
      writeFileSync(join(dist, "updates/stable/latest.json"), JSON.stringify({
        version: "0.0.1", platforms: { "windows-x86_64": { url: origin + path, signature } },
      }));
    }
  }
  writeFileSync(join(cwd, "functions/.env." + demo), [
    "BOARD_REGION=asia-northeast1", "BOARD_OWNER_UID=" + uid, "BOARD_PUSH_ENABLED=true", "BOARD_WEB_ORIGIN=" + origin,
    ...["INGEST", "OWNER", "DELIVERY", "MAINTENANCE"].map(k =>
      "BOARD_" + k + "_SERVICE_ACCOUNT=board-" + k.toLowerCase() + "@" + demo + ".iam.gserviceaccount.com"),
  ].join("\n"));
  const params = ["--project", demo, "--only", "auth,firestore,functions,hosting"];
  const entry = process.argv[2] === "--browser" ? "browser" : process.argv[2] === "--load" ? "load" : process.argv[2] === "--personal" ? "personal" : "suite";
  const command = 'node --test "' + resolve("firebase/test/" + entry + ".ts") + '"';
  execFileSync(process.execPath, [cli, "emulators:exec", ...params, command], { cwd, env, stdio: "inherit", windowsHide: true });
} catch { process.exitCode = 1; }
finally {
  if (dirname(cwd) === base) rmSync(cwd, { recursive: true, force: true, maxRetries: 4 });
}
