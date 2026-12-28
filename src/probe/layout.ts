import { existsSync, realpathSync, statSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, sep } from "node:path";
import type { Source } from "../contracts.ts";

export const trees = { main: "通常 作業", linked: "追加 作業" } as const;
export const fields = [
  "cwd", "session_id", "turn_id", "tool_name", "tool_use_id", "prompt", "source", "stop_hook_active", "old_cwd", "new_cwd",
] as const;
export class ProbeError extends Error {}
const commonHooks = [
  "SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd", "PermissionRequest", "Interrupt",
];
export function hookNames(product: Source) {
  return product === "claude" ? [...commonHooks, "PostToolUseFailure", "StopFailure", "CwdChanged"] : commonHooks;
}

function within(root: string, path: string) {
  const part = relative(root, path);
  return !isAbsolute(part) && part !== ".." && !part.startsWith(".." + sep);
}

// 手動で起動したときも、任意のディレクトリを試験の出力先にしない。
export function isLab(root: string) {
  return isAbsolute(root) && /^wtb-[\w-]{6}$/.test(basename(root)) && existsSync(join(root, ".board-probe"));
}

// 段階0だけの許可リスト。実プロジェクトの自動発見はしない。
export function locate(root: string, cwd: unknown) {
  if (typeof cwd !== "string" || !isAbsolute(cwd)) return;
  for (const [key, name] of Object.entries(trees)) {
    const tree = join(root, name);
    if (!within(tree, cwd)) continue;
    const actual = realpathSync.native(cwd);
    const base = realpathSync.native(tree);
    if (!within(realpathSync.native(root), base) || !within(base, actual) || !statSync(actual).isDirectory()) return;
    for (let path = actual; path !== base; path = dirname(path)) {
      if (dirname(path) === path || existsSync(join(path, ".git"))) return;
    }
    if (existsSync(join(base, ".git"))) return key;
  }
}
