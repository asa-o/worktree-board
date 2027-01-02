import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { InspectionError } from "./model.ts";

// 戻り値 null は、呼び出し側が明示的に許可した終了コード1だけを表す。
export type Git = (cwd: string, args: string[], mode?: boolean | "removal", input?: string) => Promise<string | null>;

// 生の stderr にはパスやファイル名が含まれるため、既知の原因だけを利用者に返す。
export class GitRemovalError extends Error {}

export function removalReason(stderr: string, killed = false) {
  if (killed) return "Git の削除処理が制限時間（120秒）を超えました。";
  if (/filename too long|file name too long|path too long/i.test(stderr)) return "ファイルのパスが長すぎます。";
  if (/permission denied|access is denied|access denied|operation not permitted|being used|resource busy|unlink of file/i.test(stderr))
    return "ファイルが使用中か、削除する権限がありません。エディターやビルドを終了し、アクセス権を確認してください。";
  if (/not empty/i.test(stderr)) return "フォルダ内にファイルが残っています。書き込み中のアプリを確認してください。";
  if (/not fully merged/i.test(stderr)) return "Git がブランチのマージを確認できません。";
  if (/modified or untracked|local changes/i.test(stderr)) return "未コミット変更または未追跡ファイルがあります。";
  if (/\blocked\b|lock file|index\.lock/i.test(stderr)) return "Git がロックされています。別の Git 操作が終わるまで待ってください。";
  if (/not a working tree|not a worktree/i.test(stderr)) return "Git にワークツリーが登録されていません。";
  if (/submodule/i.test(stderr)) return "サブモジュールを含むため削除できません。";
  return "Git の削除処理が失敗しました。登録とファイルの状態を再取得してください。";
}

export function reader(timeoutMs = 10000, environment = process.env): Git {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) {
    if (/^(PATH|PATHEXT|ComSpec|SystemRoot|SystemDrive|WINDIR|ProgramFiles.*|HOME|USERPROFILE|XDG_CONFIG_HOME|TEMP|TMP|TMPDIR)$/i.test(key)) {
      env[key] = value;
    }
  }
  Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" });

  return (cwd, args, mode = false, input) => new Promise((resolve, reject) => {
    const child = execFile("git", [
      "--no-pager", "--no-optional-locks", "--no-lazy-fetch", "--no-replace-objects",
      ...(process.platform === "win32" ? ["-c", "core.longpaths=true"] : []),
      "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
      "-c", "core.hooksPath=" + devNull, "-c", "maintenance.auto=false", "-c", "gc.auto=0",
      "-C", cwd, ...args,
    ], { env, windowsHide: true, timeout: mode === "removal" ? 120_000 : timeoutMs, killSignal: "SIGKILL",
      encoding: "buffer", maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
        if (mode === "removal") return reject(new GitRemovalError(removalReason(stderr.toString("utf8"), !!err.killed)));
        if (mode === true && err.code === 1 && !stderr.length) return resolve(null);
        const issue = err.code === "ERR_CHILD_PROCESS_STDIO_MAXBUFFER" ? "too_large" : err.killed ? "timeout" : "git";
        return reject(new InspectionError(issue));
      }
      // 削除は標準出力の文言によらず、呼び出し元でフォルダと参照の消失を検証する。
      if (mode === "removal") return resolve("");
      // 読み取り不能の警告を伴う status 等を「変更なし」にしない。
      if (stderr.length) return reject(new InspectionError("git"));
      try {
        resolve(new TextDecoder("utf-8", { fatal: true }).decode(stdout));
      } catch {
        reject(new InspectionError("invalid_output"));
      }
    });
    child.stdin?.on("error", () => reject(new InspectionError("git")));
    child.stdin?.end(input);
  });
}

export async function read(git: Git, cwd: string, ...args: string[]) {
  const value = await git(cwd, args);
  if (value === null) throw new InspectionError("git");
  return value;
}
