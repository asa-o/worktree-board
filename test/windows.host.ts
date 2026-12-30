import { execFileSync } from "node:child_process";
import { copyFileSync, cpSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { delimiter, join, resolve } from "node:path";
import { createLab } from "../src/probe/lab.ts";

// 配布するファイルだけを複製。試験対象が既に起動中なら触れない。
const lab = createLab();
try {
  const directory = join(lab.data, "Worktree Board");
  const release = resolve("src-tauri/target/release");
  mkdirSync(directory);
  for (const name of ["WebView2Loader.dll", "worktree-board.exe"]) {
    if (existsSync(join(release, name))) copyFileSync(join(release, name), join(directory, name));
  }
  cpSync(join(release, "runtime"), join(directory, "runtime"), { recursive: true });
  const profile = join(lab.env.LOCALAPPDATA, "net.worktree-board.desktop");
  mkdirSync(profile);
  writeFileSync(join(profile, "board.sqlite.json"), JSON.stringify({ repositories: [{ path: lab.main }] }));
  execFileSync("pwsh.exe", ["-NoProfile", "-File", resolve("test/windows-host.ps1"), directory], {
    cwd: lab.cwd, windowsHide: true, stdio: "inherit", timeout: 90000,
    env: { ...lab.env, WEBVIEW2_USER_DATA_FOLDER: join(lab.data, "webview"),
      PATH: lab.env.PATH.split(delimiter).filter(p => !existsSync(join(p, "node.exe"))).join(delimiter) },
  });
} finally { lab.close(); }
