import { execFile } from "node:child_process";
import { devNull } from "node:os";
import { InspectionError } from "./model.ts";

// 戻り値 null は、呼び出し側が明示的に許可した終了コード1だけを表す。
export type Git = (cwd: string, args: string[], mode?: boolean | "removal") => Promise<string | null>;

export function reader(timeoutMs = 10000, environment = process.env): Git {
  const env: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(environment)) {
    if (/^(PATH|PATHEXT|ComSpec|SystemRoot|SystemDrive|WINDIR|ProgramFiles.*|HOME|USERPROFILE|XDG_CONFIG_HOME|TEMP|TMP|TMPDIR)$/i.test(key)) {
      env[key] = value;
    }
  }
  Object.assign(env, { GIT_TERMINAL_PROMPT: "0", GIT_ALLOW_PROTOCOL: "", GIT_OPTIONAL_LOCKS: "0", LC_ALL: "C" });

  return (cwd, args, mode = false) => new Promise((resolve, reject) => {
    execFile("git", [
      "--no-pager", "--no-optional-locks", "--no-lazy-fetch", "--no-replace-objects",
      "-c", "core.fsmonitor=false", "-c", "core.untrackedCache=false",
      "-c", "core.hooksPath=" + devNull, "-c", "maintenance.auto=false", "-c", "gc.auto=0",
      "-C", cwd, ...args,
    ], { env, windowsHide: true, timeout: mode === "removal" ? 120_000 : timeoutMs, killSignal: "SIGKILL",
      encoding: "buffer", maxBuffer: 32 * 1024 * 1024 }, (err, stdout, stderr) => {
      if (err) {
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
    }).stdin?.end();
  });
}

export async function read(git: Git, cwd: string, ...args: string[]) {
  const value = await git(cwd, args);
  if (value === null) throw new InspectionError("git");
  return value;
}
