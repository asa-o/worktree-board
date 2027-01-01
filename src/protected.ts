import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { statSync } from "node:fs";
import { join } from "node:path";

export const hash = (v: string) => createHash("sha256").update(v).digest("hex");

export function identity(file: string) {
  const stat = statSync(file, { bigint: true });
  return [stat.dev, stat.ino, stat.birthtimeNs].join("-");
}

export function dpapi(input: Buffer, protect: boolean) {
  if (process.platform !== "win32") throw new Error();
  const command = [
    "$ErrorActionPreference='Stop'", "Add-Type -AssemblyName System.Security",
    "$stream=New-Object IO.MemoryStream", "[Console]::OpenStandardInput().CopyTo($stream)",
    "$result=[Security.Cryptography.ProtectedData]::" + (protect ? "Protect" : "Unprotect") +
      "($stream.ToArray(),$null,[Security.Cryptography.DataProtectionScope]::CurrentUser)",
    "[Console]::OpenStandardOutput().Write($result,0,$result.Length)",
  ].join(";");
  const result = spawnSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", command], { input, windowsHide: true, timeout: 8000 });
  if (result.status !== 0 || !result.stdout.length) throw new Error("送信資格を保護・確認できません");
  return result.stdout;
}
