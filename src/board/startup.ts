import { randomBytes } from "node:crypto";
import { spawnSync, spawn } from "node:child_process";
import { existsSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { z } from "zod";
import { configuredTarget, dpapi, hash } from "../cloud/credentials.ts";
import { boardTarget } from "../cloud-contract/environment.ts";
import { databasePath, localPath, StorageError } from "../git/storage.ts";

export function importTarget(input: string, local = process.env.LOCALAPPDATA) {
  try {
    const source = resolve(input);
    if (!local || !localPath(source) || !statSync(source).isFile() || statSync(source).size > 4096) throw new Error();
    applyTarget(JSON.parse(readFileSync(source, "utf8").replace(/^\uFEFF/, "")), local);
  } catch (e) {
    if (e instanceof StorageError) throw e;
    throw new StorageError("信頼できる配布元から受け取った接続先ファイルを確認してください。");
  }
}

// 配布版は署名対象に含めた値だけを渡す。CLI と同じ照合を毎回行う。
export function applyTarget(input: unknown, local = process.env.LOCALAPPDATA) {
  if (!local) throw new StorageError("ローカル保存先を確認してください。");
  const target = boardTarget.parse(input);
  const path = databasePath(join(local, "WorktreeBoard/firebase/production/firebase-target.json"), [], false);
  const content = JSON.stringify(target) + "\n";
  const current = configuredTarget(local);
  if (!current) {
    writeFileSync(path, content, { flag: "wx", flush: true });
    return;
  }
  if (target.projectId !== current.projectId || target.region !== current.region ||
    current.boardDomain && target.boardDomain !== current.boardDomain) {
    throw new StorageError("既存の接続先と異なるため上書きしません。");
  }
  if (current.boardDomain) return;
  // 旧形式で不足していた公開先だけを補う。同時の取り込みも直列にする。
  const pending = path + ".import";
  writeFileSync(pending, content, { flag: "wx", flush: true });
  try {
    const latest = configuredTarget(local);
    if (!latest || latest.boardDomain || latest.projectId !== target.projectId || latest.region !== target.region) throw new Error();
    renameSync(pending, path);
  } catch (error) { unlinkSync(pending); throw error; }
}

// 起動中のプロセスだけが URL を知る。呼び出し専用の鍵は API の鍵と別にする。
const descriptor = z.strictObject({ origin: z.string().regex(/^http:\/\/127\.0\.0\.1:[1-9]\d{0,4}$/),
  proof: z.string().regex(/^[\w-]{43}$/), hosting: z.string() });
function address(file: string, local: string) {
  return join(local, "WorktreeBoard", "open-" + hash(realpathSync.native(file).toLowerCase()) + ".dpapi");
}
export function announce(file: string, origin: string, proof: string, hosting: string, local = process.env.LOCALAPPDATA!) {
  const path = databasePath(address(file, local), [], false);
  const saved = dpapi(Buffer.from(JSON.stringify(descriptor.parse({ origin, proof, hosting }))), true);
  writeFileSync(path, saved, { flush: true });
  return () => { try { unlinkSync(path); } catch { /* 終了後は呼び出し不能 */ } };
}
export async function reopen(file: string, hosting: string, local = process.env.LOCALAPPDATA!) {
  if (!existsSync(file)) return false;
  try {
    const path = databasePath(address(file, local), [], true);
    if (!existsSync(path)) return false;
    const { origin, proof, hosting: active } = descriptor.parse(JSON.parse(dpapi(readFileSync(path), false).toString()));
    if (active !== hosting) return false;
    const result = await fetch(origin + "/pc/open", { method: "POST", redirect: "error",
      headers: { Origin: origin, Authorization: "Bearer " + proof }, signal: AbortSignal.timeout(3000) });
    return result.status === 204;
  } catch { return false; }
}

export function openBrowser(url: string) {
  const child = spawn(join(process.env.SystemRoot!, "explorer.exe"), [url], { stdio: "ignore", windowsHide: true });
  child.once("error", () => console.error("既定のブラウザで起動 URL を開いてください。"));
  child.unref();
}
export const shortcutOptions = z.strictObject({ desktop: z.boolean(), logon: z.boolean() });
export type Launcher = {
  proof: string; open: () => void; shortcuts: (options: z.infer<typeof shortcutOptions>) => void;
};

export function shortcuts(file: string, port: number, config: string | undefined,
  options: z.infer<typeof shortcutOptions>, folders?: { desktop: string; logon: string }) {
  // 固定のスクリプトにデータだけを渡し、リンクからは node を直接起動する。
  const root = resolve(import.meta.dirname, "../..");
  const args = [join(root, "src/board/cli.ts"), "--db", file, "--port", String(port), ...(config ? ["--config", config] : [])];
  if (args.some(s => /["\r\n\0]/.test(s))) throw new Error();
  const quoted = args.map(a => '"' + a + '"').join(" ");
  const script = [
    "$ErrorActionPreference='Stop'",
    "$shell=New-Object -ComObject WScript.Shell",
    "$folder=if ($env:BOARD_DEST) { $env:BOARD_DEST } else { [Environment]::GetFolderPath($env:BOARD_FOLDER) }",
    "if (!$folder) { throw 'folder' }",
    "$path=Join-Path $folder 'Worktree Board.lnk'",
    "$link=$shell.CreateShortcut($path)",
    "if ((Test-Path -LiteralPath $path) -and ($link.TargetPath -ne $env:BOARD_NODE -or $link.Arguments -ne $env:BOARD_ARGS)) { throw 'exists' }",
    "$link.TargetPath=$env:BOARD_NODE", "$link.WorkingDirectory=$env:BOARD_ROOT",
    "$link.Arguments=$env:BOARD_ARGS", "$link.WindowStyle=7", "$link.Save()",
  ].join(";");
  for (const key of ["desktop", "logon"] as const) {
    if (!options[key]) continue;
    const result = spawnSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
      ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 8000, windowsHide: true, env: {
        ...process.env, BOARD_NODE: process.execPath, BOARD_ROOT: root, BOARD_ARGS: quoted + (key === "desktop" ? " --open" : ""),
        BOARD_FOLDER: key === "desktop" ? "DesktopDirectory" : "Startup", BOARD_DEST: folders?.[key] ?? "",
      } });
    if (result.status !== 0) throw new Error();
  }
}

export function launcher(file: string, port: number, config: string | undefined, open: () => void): Launcher {
  return { proof: randomBytes(32).toString("base64url"), open, shortcuts: value => shortcuts(file, port, config, value) };
}
