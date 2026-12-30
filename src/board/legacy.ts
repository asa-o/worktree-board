import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, renameSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import { z } from "zod";
import { createHash } from "node:crypto";
import { databasePath, localPath } from "../git/storage.ts";

const path = z.string().max(4096).refine(v => localPath(v) && !/["\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(v));
export const location = z.strictObject({
  file: path, config: path.optional(), port: z.int().min(0).max(65535),
});
export type Location = z.infer<typeof location>;

export function shortcutArguments(root: string, file: string, port: number, config?: string) {
  const args = [join(root, "src/board/cli.ts"), "--db", file, "--port", String(port), ...(config ? ["--config", config] : [])];
  if (args.some(s => /["\r\n\0]/.test(s))) throw new Error();
  return args.map(a => '"' + a + '"').join(" ");
}

const link = z.strictObject({
  target: path, root: path, args: z.string().max(16384), desktop: z.boolean(),
});

// 保存した起動引数をコードとして扱わない。手動起動版が生成した形式だけを認める。
export function legacyOptions(raw: unknown) {
  const { target, root, args, desktop } = link.parse(raw);
  if (basename(target).toLowerCase() !== "node.exe") throw new Error();
  const parts = [...args.matchAll(/"([^"]*)"/g)].map(m => m[1]!);
  if (parts.length !== 5 && parts.length !== 7) throw new Error();
  const value = location.parse({ file: parts[2], port: Number(parts[4]), ...(parts[6] && { config: parts[6] }) });
  const expected = shortcutArguments(root, value.file, value.port, value.config);
  if (args !== expected + (desktop ? " --open" : "")) throw new Error();
  return value;
}

export interface Folders { desktop: string; logon: string }
export function inspectLinks(folders?: Folders) {
  if (process.platform !== "win32") throw new Error();
  const script = [
    "$ErrorActionPreference='Stop'",
    "$shell=New-Object -ComObject WScript.Shell",
    "$links=@()",
    "foreach($key in @('DesktopDirectory','Startup')) {",
    "$dir=if ($key -eq 'Startup') { $env:WTB_STARTUP } else { $env:WTB_DESKTOP }",
    // 新規ユーザーではスタートアップが未作成のことがある。照会のために作らない。
    "if (!$dir) { $dir=[Environment]::GetFolderPath($key,[Environment+SpecialFolderOption]::DoNotVerify) }",
    "if (!$dir -or $dir -notmatch '^[A-Za-z]:\\\\') { throw 'folder' }",
    "$file=Join-Path $dir 'Worktree Board.lnk'",
    "if (Test-Path -LiteralPath $file) {",
    "if ((Get-Item -LiteralPath $file).Attributes -band [IO.FileAttributes]::ReparsePoint) { throw 'link' }",
    "$s=$shell.CreateShortcut($file)",
    "$links+=@{file=$file;target=$s.TargetPath;root=$s.WorkingDirectory;args=$s.Arguments;desktop=($key -eq 'DesktopDirectory')}",
    "}", "}",
    "[Console]::OutputEncoding=[Text.UTF8Encoding]::new($false)",
    "[Console]::Write((ConvertTo-Json -InputObject $links -Compress))",
  ].join("\n");
  const result = spawnSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command", script], { encoding: "utf8", windowsHide: true, timeout: 12000,
      env: { ...process.env, WTB_DESKTOP: folders ? path.parse(folders.desktop) : "",
        WTB_STARTUP: folders ? path.parse(folders.logon) : "" } });
  if (result.status !== 0) throw new Error();
  const links = z.array(link.extend({ file: path })).max(2).parse(JSON.parse(result.stdout));
  const candidates = links.map(({ file, ...raw }) => legacyOptions(raw));
  const first = candidates[0];
  if (first && candidates.some(c => c.file !== first.file || c.config !== first.config || c.port !== first.port)) {
    throw new Error("デスクトップとログオン用のリンクの保存先・ポートが異なります。");
  }
  const files = links.map(({ file, desktop }) => ({ file, desktop, digest: fingerprint(file) }));
  return { options: first, desktop: links.some(l => l.desktop), logon: links.some(l => !l.desktop), files };
}
function fingerprint(file: string) {
  return createHash("sha256").update(readFileSync(databasePath(file, [], true))).digest("hex");
}

export function legacyLinks(folders?: Folders) {
  const { files, ...summary } = inspectLinks(folders);
  return summary;
}

// 本人が確認した旧リンクだけを控えに移す。ログオン登録はトレイ側で別に選択する。
export function replaceLinks(links: ReturnType<typeof inspectLinks>, dir: string, exe: string, commit: () => void) {
  const undo: (() => void)[] = [];
  try {
    if (basename(exe) !== "worktree-board.exe" || !existsSync(path.parse(exe))) throw new Error();
    const desktop = links.files.find(f => f.desktop);
    const next = join(dir, "new.lnk");
    if (desktop) {
      const script = [
        "$ErrorActionPreference='Stop'", "$shell=New-Object -ComObject WScript.Shell",
        "$link=$shell.CreateShortcut($env:BOARD_LINK)", "$link.TargetPath=$env:BOARD_EXE",
        "$link.WorkingDirectory=$env:BOARD_DIR", "$link.Save()",
        "$saved=$shell.CreateShortcut($env:BOARD_LINK)",
        "if ($saved.TargetPath -ne $env:BOARD_EXE -or $saved.Arguments) { throw 'link' }",
      ].join(";");
      const result = spawnSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
        ["-NoProfile", "-NonInteractive", "-Command", script], { timeout: 10000, windowsHide: true,
          env: { ...process.env, BOARD_LINK: next, BOARD_EXE: exe, BOARD_DIR: dirname(exe) } });
      if (result.status !== 0 || !existsSync(next)) throw new Error();
    }
    for (const item of links.files) {
      const backup = join(dir, item.desktop ? "desktop.lnk.bak" : "logon.lnk.bak");
      if (existsSync(backup) || fingerprint(item.file) !== item.digest) throw new Error();
      renameSync(item.file, backup);
      undo.push(() => { if (!existsSync(item.file)) renameSync(backup, item.file); });
      if (fingerprint(backup) !== item.digest) throw new Error();
    }
    if (desktop) {
      const expected = fingerprint(next);
      if (existsSync(desktop.file)) throw new Error();
      renameSync(next, desktop.file);
      undo.push(() => { if (fingerprint(desktop.file) === expected) renameSync(desktop.file, next); });
    }
    commit();
  } catch (error) {
    for (const restore of undo.reverse()) {
      try { restore(); } catch { /* 控えは削除しない。 */ }
    }
    throw error;
  }
}
