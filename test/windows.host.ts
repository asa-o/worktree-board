import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { createLab } from "../src/probe/lab.ts";

// 配布するファイルだけを複製。試験対象が既に起動中なら触れない。
const isolated = process.argv.includes("--isolated");
const target = resolve(process.env.CARGO_TARGET_DIR || "src-tauri/target");
const release = join(target, "release");
const lab = createLab();
try {
  const directory = join(lab.data, "Worktree Board");
  // 別の識別子でビルドした直後の本体に限り、稼働中の通常版と並べて試せる。
  if (isolated) {
    if (!process.env.CARGO_TARGET_DIR || target === resolve("src-tauri/target")) throw new Error("試験用の出力先を指定してください。");
    execFileSync("git", ["init", "--quiet", "--template=", "登録外の試作"],
      { cwd: lab.root, env: lab.env, windowsHide: true });
    execFileSync(process.execPath, ["node_modules/@tauri-apps/cli/tauri.js", "build", "--no-bundle",
      "--config", JSON.stringify({ identifier: "net.worktree-board.host-test" })], { windowsHide: true, stdio: "inherit" });
  }
  mkdirSync(directory);
  for (const name of ["WebView2Loader.dll", "worktree-board.exe"]) {
    if (existsSync(join(release, name))) copyFileSync(join(release, name),
      join(directory, isolated && name.endsWith(".exe") ? "board-host-test.exe" : name));
  }
  cpSync(join(release, "runtime"), join(directory, "runtime"), { recursive: true });
  const profile = join(lab.env.LOCALAPPDATA, "net.worktree-board.desktop");
  mkdirSync(profile);
  writeFileSync(join(profile, "board.sqlite.json"), JSON.stringify({ repositories: [{ path: lab.main, target: "main" }] }));
  execFileSync("pwsh.exe", ["-NoProfile", "-File", resolve("test/windows-host.ps1"), directory, lab.main], {
    cwd: isolated ? lab.root : lab.cwd, windowsHide: true, stdio: "inherit", timeout: 120000,
    env: { ...lab.env, WEBVIEW2_USER_DATA_FOLDER: join(lab.data, "webview"),
      PATH: lab.env.PATH.split(delimiter).filter(p => !existsSync(join(p, "node.exe"))).join(delimiter) },
  });
  if (isolated) {
    if (existsSync(lab.linked) || !existsSync(join(lab.main, "sample.txt"))) throw new Error("試験用の削除結果が異なります。");
    execFileSync("git", ["show-ref", "--verify", "--quiet", "refs/heads/probe"],
      { cwd: lab.main, env: lab.env, windowsHide: true });
  }
} finally { lab.close(); }
