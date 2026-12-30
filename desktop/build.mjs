import { boardTarget } from "../src/cloud-contract/environment.ts";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { rolldown } from "rolldown";

// 個人版の入力は配備処理が用意する公開情報だけ。秘密鍵はビルドに渡さない。
const personal = process.argv[2] === "--personal" ? JSON.parse(readFileSync(join(process.argv[3], "build.json"), "utf8")) : undefined;
const distribution = !!personal || process.argv[2] === "--distribution";
const integration = distribution || process.argv[2] === "--integration";
const setup = integration || process.argv[2] === "--setup";
const resident = setup || process.argv[2] === "--resident";
const target = boardTarget.parse(personal?.target ?? {
  projectId: "fictional-board", region: "asia-northeast1", boardDomain: "board.example.com",
});
assert.equal(process.argv.length, personal ? 4 : resident ? 3 : 2);
if (personal) {
  assert.match(personal.version, /^1\.0\.\d{1,5}$/);
  assert.match(personal.publicKey, /^[\w+/]+=*$/);
}
const cwd = import.meta.dirname;
const root = dirname(cwd);
const env = { ...process.env };
for (const key of Object.keys(env)) {
  if (/^(TAURI_|W0_|WTB_RELEASE_|NODE_OPTIONS|NODE_PATH)/i.test(key)) delete env[key];
}
function run(program, args, silent = false) {
  const result = spawnSync(program, args, { cwd, env, windowsHide: true,
    stdio: silent ? "ignore" : "inherit", timeout: 900_000 });
  if (result.status !== 0) throw new Error(program + " の実行に失敗しました。");
}
function check(program, args, prefix) {
  const version = execFileSync(program, args, { cwd, env, windowsHide: true, encoding: "utf8" });
  assert.ok(version.startsWith(prefix), prefix + " が必要です。");
}
const hash = file => createHash("sha256").update(readFileSync(file)).digest("hex");
assert.equal(process.platform + "-" + process.arch, "win32-x64");
assert.equal(process.version, "v24.18.1");
assert.equal(hash(process.execPath), "ac51903c4c111815d52280b1fdcc8da067cbb37e2fe1a765097b85c3292c8582");
const license = join(dirname(process.execPath), "LICENSE");
assert.equal(hash(license), "d9c4eeda951d6d08f4aa1316b61aafcf67e6da5f79b18f8edeb56fa6abdc038c");
check("rustc", ["-V"], "rustc 1.97.0 ");
check("cargo", ["-V"], "cargo 1.97.0 ");
check("makensis.exe", ["/VERSION"], "v3.11");
const cli = join(cwd, "node_modules/@tauri-apps/cli/tauri.js");
check(process.execPath, [cli, "--version"], "tauri-cli 2.13.1");
const out = join(cwd, "out");
mkdirSync(out, { recursive: true });
const build = personal ? resolve(process.argv[3]) : mkdtempSync(join(out, distribution ? "w5-" : integration ? "w4-" : setup ? "w3-" : resident ? "w1-" : "w0-"));
const vm = join(build, "input");
const payload = join(build, "payload");
const archive = join(build, "windows");
const releases = [];
const binding = createHash("sha256").update(JSON.stringify(target)).digest("hex");
if (distribution) mkdirSync(archive);
mkdirSync(vm);
mkdirSync(payload);
copyFileSync(process.execPath, join(payload, "node.exe"));
copyFileSync(license, join(payload, "NODE-LICENSE"));
if (!resident) writeFileSync(join(payload, "target.json"), JSON.stringify(target));
const assets = join(root, "dist/assets");
mkdirSync(join(payload, "dist/assets"), { recursive: true });
copyFileSync(join(root, "dist/index.html"), join(payload, "dist/index.html"));
for (const name of readdirSync(assets)) {
  if (!/^[\w.-]+\.(?:js|css)$/.test(name)) throw new Error("未確認の画面資源です。");
  copyFileSync(join(assets, name), join(payload, "dist/assets", name));
}
const bundle = await rolldown({ input: integration ?
  { resident: join(cwd, "resident.ts"), bridge: join(cwd, "bridge.ts"), configure: join(cwd, "configure.ts") } : join(cwd, resident ? "resident.ts" : "entry.ts"), platform: "node",
  // UMD 版の内部 require は静的にたどれないため、配布元の ESM をまとめる。
  resolve: { alias: { "jsonc-parser": join(root, "node_modules/jsonc-parser/lib/esm/main.js") } },
  transform: { define: { __PERSONAL__: JSON.stringify(!!personal), __DISTRIBUTION__: JSON.stringify(distribution), __WITH_PROFILE__: JSON.stringify(integration), __BOARD_TARGET__: JSON.stringify(setup ? JSON.stringify(target) : "") } },
  onwarn(warning, warn) {
  if (warning.code === "UNRESOLVED_IMPORT") throw new Error("未解決の依存があります。");
  warn(warning);
} });
try {
  const result = await bundle.write({ dir: payload, format: "esm",
    entryFileNames: integration ? "[name].mjs" : resident ? "resident.mjs" : "board.mjs", chunkFileNames: "lib-[hash].mjs" });
  if (!resident) assert.ok(result.output.some(item => item.type === "chunk" && item.isDynamicEntry));
  if (resident) {
    const bundled = readFileSync(join(payload, "resident.mjs"), "utf8");
    assert.equal(bundled.includes(target.boardDomain), setup);
    assert.ok(!bundled.includes("__BOARD_TARGET__"));
  }
  if (integration) {
    // 不正な引数では設定を読まずに終了する。静的な依存の不足は署名前に検出する。
    const check = spawnSync(join(payload, "node.exe"), ["configure.mjs"], {
      env, cwd: payload, input: "", windowsHide: true, timeout: 10000, encoding: "utf8",
    });
    assert.equal(check.status, 0, "連携設定の同梱物だけで起動できません。");
    assert.match(check.stdout.trim(), /^notice [a-zA-Z0-9+/]+=*$/);
  }
  for (const item of result.output) {
    assert.ok(item.type === "chunk" && !item.code.includes(root.replaceAll("\\", "/")));
  }
} finally { await bundle.close(); }

if (integration) {
  const files = [];
  const owned = ["!macro RemoveOwned tag"];
  for (const name of readdirSync(payload, { recursive: true })) {
    if (statSync(join(payload, name)).isDirectory()) continue;
    assert.match(name, /^(?:node\.exe|NODE-LICENSE|[\w-]+\.mjs|dist\\index\.html|dist\\assets\\[\w.-]+\.(?:js|css))$/);
    const path = '"$INSTDIR\\versions\\${tag}\\' + name + '"';
    files.push(name);
    owned.push("  IfFileExists " + path + " 0 +2", "  Delete " + path);
  }
  if (personal) writeFileSync(join(build, "owned.json"), JSON.stringify(files));
  writeFileSync(join(build, "owned.nsh"), [...owned, "!macroend", ""].join("\n"));
}

const bin = resolve(cwd, env.CARGO_TARGET_DIR ?? "target", "release");
const verify = join(vm, "verify.exe");
const temp = mkdtempSync(join(tmpdir(), "board-w0-"));
const key = join(temp, "probe.key");
const signer = (...args) => run(process.execPath, [cli, "signer", ...args], true);
try {
  if (personal) {
    env.W0_PUBLIC_KEY = personal.publicKey;
    env.WTB_RELEASE_PERSONAL = "1";
  } else {
    signer("generate", "--ci", "-w", key);
    env.W0_PUBLIC_KEY = readFileSync(key + ".pub", "utf8").trim();
  }
  for (const version of personal ? [personal.version] : resident && !integration ? ["0.0.1"] : ["0.0.1", "0.0.2"]) {
    const dest = join(distribution ? archive : vm, version);
    if (distribution) {
      env.WTB_RELEASE_ORIGIN = "https://" + target.boardDomain;
      env.WTB_RELEASE_BINDING = binding;
      env.WTB_RELEASE_VERSION = version;
    }
    mkdirSync(dest);
    env.TAURI_CONFIG = JSON.stringify({ version, ...(personal && { productName: "Worktree Board", identifier: "net.worktreeboard.personal" }) });
    const features = resident ? ["--features", "resident", "--bin", "worktree-board", ...(personal ? [] : ["--bin", "verify"])] : [];
    if (integration) features.push("--bin", "worktree-board-bridge");
    run("cargo", ["build", "--release", "--locked", ...features]);
    const loader = join(bin, "WebView2Loader.dll");
    assert.equal(hash(loader), "86545b66cdb0603bc26b626fb9ad610cb6e71f28d468f5ea66df23b03dda96d5");
    if (resident) {
      if (integration) copyFileSync(join(bin, "worktree-board-bridge.exe"), join(build, "worktree-board-bridge.exe"));
      copyFileSync(loader, join(build, "WebView2Loader.dll"));
      copyFileSync(join(bin, "worktree-board.exe"), join(build, "worktree-board.exe"));
    } else {
      copyFileSync(loader, join(payload, "WebView2Loader.dll"));
      copyFileSync(join(bin, "board-probe.exe"), join(payload, "board-probe.exe"));
    }
    if (version === "0.0.1") copyFileSync(join(bin, "verify.exe"), verify);
    run("makensis.exe", ["/V2", "/INPUTCHARSET", "UTF8", "/DVERSION=" + version,
      ...(personal ? ["/DPERSONAL"] : []), ...(integration ? ["/DINTEGRATION"] : []), ...(distribution ? ["/DBINDING=" + binding] : []), "/DDEST=" + dest, "/DPAYLOAD=" + payload, distribution || resident && version === "0.0.1" ? "resident.nsi" : "probe.nsi"]);
    const file = join(dest, distribution ? "WorktreeBoard-x64-setup.exe" : "BoardProbe-x64.exe");
    if (personal) break;
    signer("sign", "-f", key, "-p", "", "--app-version", version, file);
    if (distribution) {
      releases.push({ version, sha256: hash(file) });
      mkdirSync(join(vm, version));
      for (const ext of ["", ".sig"]) copyFileSync(file + ext, join(vm, version, "BoardProbe-x64.exe" + ext));
    }
    run(verify, [version, "check"]);
    console.log(version, statSync(file).size, "バイト");
  }
} finally {
  for (const file of [key, key + ".pub"]) {
    try { unlinkSync(file); } catch (error) { if (error.code !== "ENOENT") throw error; }
  }
  rmdirSync(temp);
}

if (personal) process.exit(0);
if (distribution) {
  const policy = { target, channel: "test", publicKey: env.W0_PUBLIC_KEY, current: "0.0.2", releases };
  writeFileSync(join(build, "windows.json"), JSON.stringify(policy));
  const { inspectArchive } = await import("../firebase/windows.ts");
  const latest = inspectArchive(build, target, "test");
  const updates = join(build, "offline-test/updates/stable");
  mkdirSync(updates, { recursive: true });
  writeFileSync(join(updates, "latest.json"), JSON.stringify(latest));
  const downloads = join(build, "offline-test/downloads", latest.version);
  mkdirSync(downloads, { recursive: true });
  for (const ext of ["", ".sig"]) {
    const name = "WorktreeBoard-x64-setup.exe" + ext;
    copyFileSync(join(archive, latest.version, name), join(downloads, name));
  }
}

if (resident) {
  // 試験バイナリは NSIS に含めず、Sandbox の検査にだけ使う。
  if (distribution) {
    env.WTB_RELEASE_VERSION = "0.0.1";
    env.TAURI_CONFIG = JSON.stringify({ version: "0.0.1" });
  }
  const report = execFileSync("cargo", ["test", "--locked", "--release", "--features", "resident",
    "--bin", "worktree-board", "--no-run", "--message-format=json"], { cwd, env, encoding: "utf8" });
  const binary = report.trim().split("\n").map(line => JSON.parse(line)).find(
    entry => entry.target?.name === "worktree-board" && entry.profile?.test && entry.executable);
  assert.ok(binary);
  if (distribution) {
    env.WTB_PROBE_BUILD = build.split("\\").at(-1);
    // Cargo が用意する試験用 DLL の検索先を利用する。
    run("cargo", ["test", "--locked", "--release", "--features", "resident", "--bin", "worktree-board",
      "--", "--ignored", "--exact", "update::tests::verify_fixture"]);
  }
  copyFileSync(binary.executable, join(vm, "resident-test.exe"));
  console.log("常駐試験版の署名を確認しました。", build);
  process.exit(0);
}

// 新旧の一式入れ替えと署名後の変更を検査する。実行はしない。
const bad = join(build, "negative");
mkdirSync(join(bad, "0.0.2"), { recursive: true });
const verifier = join(bad, "verify.exe");
copyFileSync(verify, verifier);
for (const version of ["0.0.1", "0.0.2"]) {
  const bytes = readFileSync(join(vm, version, "BoardProbe-x64.exe"));
  if (version === "0.0.2") bytes[100] ^= 1;
  writeFileSync(join(bad, "0.0.2/BoardProbe-x64.exe"), bytes);
  copyFileSync(join(vm, version, "BoardProbe-x64.exe.sig"), join(bad, "0.0.2/BoardProbe-x64.exe.sig"));
  assert.equal(spawnSync(verifier, ["0.0.2", "check"], { stdio: "ignore", windowsHide: true }).status, 1);
}
console.log("試験版2つと署名拒否2件を確認しました。", build);
