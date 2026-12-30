import { basename, join } from "node:path";
import { z } from "zod";
import type { Source } from "../contracts.ts";
import { localPath } from "../git/storage.ts";

// 段階0の CLI で受信を確認できた通知に限定する。任意イベントの再生試験は別に行う。
const basic = ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"];
export const questionMatcher = "^request_user_input$";
export function fixedCommand(path: string) {
  if (!localPath(path) || basename(path) !== "worktree-board-bridge.exe" || /["$%\x60\x00-\x1f]/.test(path)) throw new Error();
  return path;
}

export function progressServer(product: Source, file: string, bridge?: string) {
  if (bridge !== undefined) return { command: fixedCommand(bridge), args: [product, "mcp"] };
  return { command: process.execPath, args: ["--disable-warning=ExperimentalWarning",
    join(import.meta.dirname, "../progress/cli.ts"), product, "mcp", "--db", file] };
}

const existing = z.object({
  disableAllHooks: z.boolean().optional(),
  hooks: z.record(z.string(), z.array(z.object({
    matcher: z.unknown().optional(), hooks: z.array(z.object({ command: z.string().optional() })),
  }))).optional(),
});

export function handler(product: Source, root: string, bridge?: string) {
  const entry = join(import.meta.dirname, "hook.ts");
  const paths = bridge === undefined ? [process.execPath, entry, root] : [fixedCommand(bridge)];
  if (paths.some(path => !localPath(path) || /["$%\x60\r\n]/.test(path))) throw new Error();
  const quote = (arg: string) => JSON.stringify(arg.replaceAll("\\", "/"));
  const powershell = process.platform === "win32";
  const args = bridge === undefined ? [process.execPath, entry, product, root] : [bridge, product, "hook"];
  const command = (powershell ? "& " : "") + args.map(quote).join(" ");
  return { type: "command", command, timeout: 3, ...(powershell && product === "claude" ? { shell: "powershell" } : {}) };
}

export function additions(product: Source, root: string, previous: unknown, bridge?: string) {
  const settings = existing.parse(previous);
  const events = [...basic, ...product === "claude" ? ["PostToolUseFailure"] : ["PermissionRequest", "Interrupt", "PreToolUse"]];
  const definition = handler(product, root, bridge);
  const present: string[] = [];
  const review: string[] = [];
  const append: Record<string, { matcher?: string; hooks: ReturnType<typeof handler>[] }[]> = {};
  for (const name of events) {
    // 同期の質問は応答があるまで PostToolUse が来ない。他のツールに起動コストを加えない。
    const matcher = name === "PreToolUse" ? questionMatcher : undefined;
    const groups = settings.hooks?.[name] ?? [];
    const commands = groups.flatMap(group => group.hooks.map(h => h.command ?? ""));
    if (groups.some(g => (!matcher || !g.matcher || g.matcher === matcher) &&
        g.hooks.some(h => h.command === definition.command))) present.push(name);
    else if (commands.some(c => /\/activity\/hook\.ts|\bworktree-board-bridge\.exe/i.test(c.replaceAll("\\", "/")))) review.push(name);
    else append[name] = [{ ...(matcher && { matcher }), hooks: [definition] }];
  }
  return { disabled: settings.disableAllHooks ?? false, present, review, append };
}
