import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { renameSync } from "node:fs";
import { join } from "node:path";

// Windows では読み取り中のファイルに対して rename が EPERM でも、
// 読み手が削除の共有を許していれば ReplaceFile で置き換えられる。
// 別プロセスの起動中にも設定が変わり得るため、書き手を排除して再照合する。
const script = `
$ErrorActionPreference = 'Stop'
try {
  $file = $env:WTB_FILE
  $temp = $env:WTB_TEMP
  foreach ($path in @($file, $temp)) {
    if ([IO.File]::GetAttributes($path) -band [IO.FileAttributes]::ReparsePoint) { exit 10 }
  }
  $sha = [Security.Cryptography.SHA256]::Create()
  $reader = [IO.File]::Open($file, 'Open', 'Read', ([IO.FileShare]::Read -bor [IO.FileShare]::Delete))
  try {
    if ([Convert]::ToBase64String($sha.ComputeHash($reader)) -cne $env:WTB_BEFORE) { exit 10 }
    if ([Convert]::ToBase64String($sha.ComputeHash([IO.File]::ReadAllBytes($temp))) -cne $env:WTB_AFTER) { exit 10 }
    [IO.File]::Replace($temp, $file, [System.Management.Automation.Language.NullString]::Value)
  } finally { $reader.Dispose() }
} catch {
  if (($_.Exception.GetBaseException().HResult -band 65535) -in 32,33) { exit 11 }
  exit 12
}
exit 0
`;

export type SaveIssue = "locked" | "denied" | "changed" | "space" | "failed";

export function saveIssue(error: unknown): SaveIssue {
  switch ((error as NodeJS.ErrnoException | undefined)?.code) {
    case "EBUSY": return "locked";
    case "EPERM": case "EACCES": return "denied";
    case "ESTALE": return "changed";
    case "ENOSPC": return "space";
    default: return "failed";
  }
}

export function changedSetting() {
  return Object.assign(new Error(), { code: "ESTALE" });
}

export function replaceSetting(temp: string, file: string, before: string | null, after: string) {
  try {
    renameSync(temp, file);
  } catch (error) {
    const root = process.env.SystemRoot;
    if (process.platform !== "win32" || !root || before === null ||
        !["locked", "denied"].includes(saveIssue(error))) throw error;
    const digest = (text: string) => createHash("sha256").update(text).digest("base64");
    const result = spawnSync(join(root, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script], {
        windowsHide: true, timeout: 3000, stdio: "ignore",
        env: { SystemRoot: root, WTB_FILE: file, WTB_TEMP: temp, WTB_BEFORE: digest(before), WTB_AFTER: digest(after) },
      });
    if (result.status === 0) return;
    if (result.status === 10) throw changedSetting();
    if (result.status === 11) throw Object.assign(new Error(), { code: "EBUSY" });
    throw error;
  }
}
