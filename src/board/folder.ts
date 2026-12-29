import { execFile } from "node:child_process";
import { join } from "node:path";
import { promisify } from "node:util";
import { localPath, RequestError } from "./settings.ts";

// ブラウザから絶対パスを得られないため、ボードを起動した Windows 上で開く。
// コマンドは固定し、フォームの入力値は渡さない。
const script = `
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Windows.Forms
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)
$dialog = [System.Windows.Forms.FolderBrowserDialog]::new()
try {
  $dialog.Description = 'ローカル Git リポジトリのルートフォルダを選択'
  $dialog.ShowNewFolderButton = $false
  if ($dialog.ShowDialog() -eq [System.Windows.Forms.DialogResult]::OK) {
    [Console]::Write($dialog.SelectedPath)
  }
} finally {
  $dialog.Dispose()
}`;

async function windowsFolder(signal: AbortSignal) {
  if (process.platform !== "win32" || !process.env.SystemRoot) throw new Error();
  const program = join(process.env.SystemRoot, "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  const { stdout } = await promisify(execFile)(program, [
    "-NoLogo", "-NoProfile", "-NonInteractive", "-STA", "-Command", script,
  ], { signal, windowsHide: true, encoding: "utf8", timeout: 180_000, maxBuffer: 32 * 1024 });
  return stdout || null;
}

export function folderPicker(pick = windowsFolder) {
  let picking = false;
  return async (signal: AbortSignal) => {
    if (picking) throw new RequestError(409, "フォルダ選択画面がすでに開いています。");
    picking = true;
    try {
      const path = await pick(signal);
      if (path !== null && (!localPath(path) || /[\0\r\n]/.test(path) || path.length > 4096)) {
        throw new Error();
      }
      return { path };
    } catch {
      throw new RequestError(503, "ローカルフォルダを選択できませんでした。絶対パスを直接入力してください。");
    } finally {
      picking = false;
    }
  };
}
