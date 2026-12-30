import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { delimiter, dirname, join, resolve } from "node:path";
import { boardTarget } from "../src/cloud-contract/environment.ts";
import { dpapi } from "../src/cloud/credentials.ts";
import { lockWriter } from "../src/git/database.ts";
import { currentRelease, filename, type PersonalRelease } from "../firebase/windows.ts";
import { stage } from "../firebase/stage.ts";

const cli = join(import.meta.dirname, "node_modules/@tauri-apps/cli/tauri.js");
const firebase = join(dirname(process.execPath), "node_modules/firebase-tools/lib/bin/firebase.js");

function sign(args: string[], key?: string) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) if (/^(TAURI_|NODE_OPTIONS|NODE_PATH)/i.test(name)) delete env[name];
  if (key) env.TAURI_SIGNING_PRIVATE_KEY = key;
  execFileSync(process.execPath, [cli, "signer", ...args], { env, windowsHide: true, stdio: "ignore", timeout: 60000 });
}

// 秘密鍵は初回生成時だけ一時ファイルに書き出す。以降は署名プロセスにだけ渡す。
function owner(dir: string, work: string, target: PersonalRelease["target"], previous?: PersonalRelease) {
  const path = join(dir, "owner.dpapi");
  if (!existsSync(path)) {
    if (previous || readdirSync(join(dir, "windows")).length) throw new Error("配布元の鍵が見つかりません。");
    const file = join(work, "owner.key");
    sign(["generate", "--ci", "-w", file]);
    const secret = readFileSync(file, "utf8").trim();
    unlinkSync(file);
    const publicKey = readFileSync(file + ".pub", "utf8").trim();
    writeFileSync(path, dpapi(Buffer.from(JSON.stringify({ target, publicKey, secret })), true), { flag: "wx" });
  }
  const value = JSON.parse(dpapi(readFileSync(path), false).toString());
  if (JSON.stringify(value.target) !== JSON.stringify(target) || !value.secret || !value.publicKey ||
      previous && previous.publicKey !== value.publicKey) throw new Error("配布元が異なります。");
  return { publicKey: String(value.publicKey), secret: String(value.secret) };
}

function build(work: string) {
  const env = { ...process.env };
  const tools = resolve(".local/w0-tools");
  if (existsSync(join(tools, "rust/bin/rustc.exe"))) {
    env.PATH = [join(tools, "rust/bin"), join(tools, "mingw64/bin"), join(tools, "nsis-3.11"), env.PATH].join(delimiter);
    env.CARGO_HOME = join(tools, "cargo");
    env.CARGO_TARGET_DIR = join(tools, "target");
  }
  execFileSync(process.execPath, [join(import.meta.dirname, "build.mjs"), "--personal", work],
    { env, windowsHide: true, stdio: "inherit" });
}

export async function publish(root: string, deploy: (path: string, project: string) => Promise<void>) {
  const prod = join(root, "production");
  const target = boardTarget.parse(JSON.parse(readFileSync(join(prod, "firebase-target.json"), "utf8").replace(/^\uFEFF/, "")));
  if (target.projectId === "fictional-board" || target.boardDomain.endsWith(".example.com") ||
      existsSync(join(prod, "windows.json")) || existsSync(join(prod, "windows"))) throw new Error("個人用の配布先を確認してください。");
  const dir = join(root, "personal");
  const lock = lockWriter(join(dir, "deploy"));
  try {
    const archive = join(dir, "windows");
    mkdirSync(archive, { recursive: true });
    if (!lstatSync(archive).isDirectory()) throw new Error();
    const previous = currentRelease(dir);
    // 配備中断時も同じ URL を別内容で使い回さない。
    const tags = readdirSync(archive).filter(tag => /^1\.0\.\d{1,5}$/.test(tag));
    const next = 1 + Math.max(0, ...tags.map(tag => Number(tag.slice(4))));
    if (next > 65535 || previous && !tags.includes(previous.version)) throw new Error("前回の配布物を確認してください。");
    const version = "1.0." + next;
    const parent = realpathSync.native(dir);
    const work = mkdtempSync(join(parent, "build-"));
    try {
      const { publicKey, secret } = owner(dir, work, target, previous);
      writeFileSync(join(work, "build.json"), JSON.stringify({ target, version, publicKey }));
      console.log("Windows 版 " + version + " を作成します。");
      build(work);
      const folder = join(work, "windows", version);
      const exe = join(folder, filename);
      sign(["sign", "-p", "", "--app-version", version, exe], secret);
      const sha256 = createHash("sha256").update(readFileSync(exe)).digest("hex");
      const release = { target, version, publicKey, sha256 };
      const state = join(work, "current.dpapi");
      writeFileSync(state, dpapi(Buffer.from(JSON.stringify(release)), true));
      renameSync(folder, join(archive, version));
      await stage(root, target.projectId, path => deploy(path, target.projectId), release);
      // 配備が成功するまで Web 単独配備は前回の確定版を使う。
      renameSync(state, join(dir, "current.dpapi"));
      // 現行と直前の確定版だけを残す。失敗した版は次回の成功後に整理する。
      for (const tag of tags) {
        if (tag === previous?.version) continue;
        const old = join(archive, tag);
        try {
          if (!lstatSync(old).isDirectory()) continue;
          for (const name of [filename, filename + ".sig"]) {
            const file = join(old, name);
            if (lstatSync(file, { throwIfNoEntry: false })?.isFile()) unlinkSync(file);
          }
          if (!readdirSync(old).length) rmdirSync(old);
        } catch { /* 使用中なら次回に整理する。 */ }
      }
      return version;
    } finally {
      if (dirname(work) === parent && realpathSync.native(work) === work) rmSync(work, { recursive: true, maxRetries: 5 });
    }
  } finally { lock?.close(); }
}

if (import.meta.main) {
  try {
    if (!process.env.LOCALAPPDATA || process.argv.length !== 2 || !existsSync(firebase)) throw new Error();
    const root = join(process.env.LOCALAPPDATA, "WorktreeBoard/firebase");
    const version = await publish(root, async (cwd, project) => {
      execFileSync(process.execPath, [firebase, "deploy", "--only", "hosting", "--project", project, "--non-interactive"],
        { cwd, windowsHide: true, stdio: "inherit" });
    });
    console.log("ボードと Windows 版 " + version + " を Hosting に反映しました。");
  } catch {
    console.error("反映を完了できませんでした。ビルド環境、配布元の Windows ユーザーと Firebase 設定を確認してください。");
    process.exitCode = 1;
  }
}
