import { join } from "node:path";
import { z } from "zod";
import type { Source } from "../contracts.ts";
import { localPath } from "../git/storage.ts";

// 段階0の CLI で受信を確認できた通知に限定する。任意イベントの再生試験は別に行う。
const basic = ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"];
export const questionMatcher = "^request_user_input$";
export function progressServer(product: Source, file: string) {
  return { command: process.execPath, args: ["--disable-warning=ExperimentalWarning",
    join(import.meta.dirname, "../progress/cli.ts"), product, "mcp", "--db", file] };
}

const existing = z.object({
  disableAllHooks: z.boolean().optional(),
  hooks: z.record(z.string(), z.array(z.object({
    matcher: z.unknown().optional(), hooks: z.array(z.object({ command: z.string().optional() })),
  }))).optional(),
});

export function handler(product: Source, root: string) {
  const entry = join(import.meta.dirname, "hook.ts");
  const paths = [process.execPath, entry, root];
  if (paths.some(path => !localPath(path) || /["$%\x60\r\n]/.test(path))) throw new Error();
  const quote = (arg: string) => JSON.stringify(arg.replaceAll("\\", "/"));
  const powershell = process.platform === "win32";
  const command = (powershell ? "& " : "") + [process.execPath, entry, product, root].map(quote).join(" ");
  return { type: "command", command, timeout: 3, ...(powershell && product === "claude" ? { shell: "powershell" } : {}) };
}

export function additions(product: Source, root: string, previous: unknown) {
  const settings = existing.parse(previous);
  const events = [...basic, ...product === "claude" ? ["PostToolUseFailure"] : ["PermissionRequest", "Interrupt", "PreToolUse"]];
  const definition = handler(product, root);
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
    else if (commands.some(c => c.replaceAll("\\", "/").includes("/activity/hook.ts"))) review.push(name);
    else append[name] = [{ ...(matcher && { matcher }), hooks: [definition] }];
  }
  return { disabled: settings.disableAllHooks ?? false, present, review, append };
}
