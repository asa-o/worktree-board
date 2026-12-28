import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, delimiter, dirname, join } from "node:path";
import { ProbeError, trees } from "./layout.ts";

// 実行元の資格情報、Git 設定、エージェント設定は継承しない。
function isolatedEnv(root: string) {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ["PATH", "PATHEXT", "ComSpec", "SystemRoot", "WINDIR", "SystemDrive",
    "ProgramFiles", "ProgramFiles(x86)", "ProgramW6432", "PROCESSOR_ARCHITECTURE", "LANG"]) {
    if (process.env[key]) env[key] = process.env[key];
  }
  const home = join(root, "home");
  const temp = join(root, "tmp");
  const codex = join(home, ".codex");
  const claude = join(home, ".claude");
  for (const dir of [codex, claude, temp, join(home, "roaming"), join(home, "local")]) {
    mkdirSync(dir, { recursive: true });
  }
  const bash = join(env.ProgramFiles ?? "", "Git", "bin", "bash.exe");
  if (existsSync(bash)) env.CLAUDE_CODE_GIT_BASH_PATH = bash;

  return {
    ...env, PATH: dirname(process.execPath) + delimiter + env.PATH,
    HOME: home, USERPROFILE: home, TMP: temp, TEMP: temp, TMPDIR: temp,
    LOCALAPPDATA: join(home, "local"), APPDATA: join(home, "roaming"),
    GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: join(home, ".gitconfig"), GIT_TERMINAL_PROMPT: "0",
    CODEX_HOME: codex, CLAUDE_CONFIG_DIR: claude,
    CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1", DISABLE_AUTOUPDATER: "1",
    DISABLE_TELEMETRY: "1", DISABLE_ERROR_REPORTING: "1", NO_COLOR: "1",
  };
}

export function createLab() {
  const parent = realpathSync.native(tmpdir());
  const root = mkdtempSync(join(parent, "wtb-"));
  function close() {
    if (dirname(root) !== parent || !/^wtb-[\w-]{6}$/.test(basename(root)) || realpathSync.native(root) !== root) {
      throw new ProbeError("試験領域を確認できません");
    }
    rmSync(root, { recursive: true, maxRetries: 8, retryDelay: 100 });
  }
  try {
    const env = isolatedEnv(root);
    const main = join(root, trees.main);
    const linked = join(root, trees.linked);
    const cwd = join(linked, "配下");
    const data = join(root, "data");
    writeFileSync(join(root, ".board-probe"), "");
    mkdirSync(main);
    mkdirSync(data);
    const git = (...args: string[]) => execFileSync("git", args, {
      env, cwd: main, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 10000,
    }).trim();
    git("init", "--quiet", "--initial-branch=main", "--template=");
    writeFileSync(join(main, "sample.txt"), "試験用\n");
    git("add", "sample.txt");
    git("-c", "user.name=Board", "-c", "user.email=board@example.invalid", "commit", "-qm", "試験用の初期状態");
    git("worktree", "add", "-q", "-b", "probe", linked);
    mkdirSync(cwd);
    const head = git("rev-parse", "HEAD");
    return { root, main, linked, cwd, data, env, head, close };
  } catch {
    close();
    throw new ProbeError("試験環境を作成できません");
  }
}

export type Lab = ReturnType<typeof createLab>;
