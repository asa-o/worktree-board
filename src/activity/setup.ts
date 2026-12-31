import { join } from "node:path";
import { z } from "zod";
import type { Source } from "../contracts.ts";
import { localPath } from "../git/storage.ts";

// 段階0の CLI で受信を確認できた通知に限定する。任意イベントの再生試験は別に行う。
const basic = ["SessionStart", "UserPromptSubmit", "PostToolUse", "Stop", "SessionEnd"];
export const questionMatcher = "^request_user_input$";
export function progressServer(product: Source, file: string, helper?: string) {
  if (helper) return { command: process.execPath, args: ["--disable-warning=ExperimentalWarning", helper, "mcp", product] };
  return { command: process.execPath, args: ["--disable-warning=ExperimentalWarning",
    join(import.meta.dirname, "../progress/cli.ts"), product, "mcp", "--db", file] };
}

const existing = z.object({
  disableAllHooks: z.boolean().optional(),
  hooks: z.record(z.string(), z.array(z.object({
    matcher: z.unknown().optional(), hooks: z.array(z.object({ command: z.string().optional() })),
  }))).optional(),
});

export function handler(product: Source, root: string, helper?: string) {
  const entry = helper ?? join(import.meta.dirname, "hook.ts");
  const paths = [process.execPath, entry, root];
  if (paths.some(path => !localPath(path) || /["$%\x60\r\n]/.test(path))) throw new Error();
  const quote = (arg: string) => JSON.stringify(arg.replaceAll("\\", "/"));
  const powershell = process.platform === "win32";
  const args = helper ? [process.execPath, entry, "hook", product] : [process.execPath, entry, product, root];
  const command = (powershell ? "& " : "") + args.map(quote).join(" ");
  return { type: "command", command, timeout: 3, ...(powershell && product === "claude" ? { shell: "powershell" } : {}) };
}

export function additions(product: Source, root: string, previous: unknown, helper?: string) {
  const settings = existing.parse(previous);
  const events = [...basic, ...product === "claude" ? ["PostToolUseFailure"] : ["PermissionRequest", "Interrupt", "PreToolUse"]];
  const definition = handler(product, root, helper);
  const present: string[] = [];
  const review: string[] = [];
  const append: Record<string, { matcher?: string; hooks: ReturnType<typeof handler>[] }[]> = {};
  for (const name of events) {
    // 同期の質問は応答があるまで PostToolUse が来ない。他のツールに起動コストを加えない。
    const matcher = name === "PreToolUse" ? questionMatcher : undefined;
    const groups = settings.hooks?.[name] ?? [];
    const commands = groups.flatMap(group => group.hooks.map(h => h.command ?? ""));
    const related = commands.filter(c => /\/(?:activity\/hook\.ts|helper\.mjs)\b/i.test(c.replaceAll("\\", "/")));
    if (helper && related.length > 1) review.push(name);
    else if (groups.some(g => (!matcher || !g.matcher || g.matcher === matcher) &&
        g.hooks.some(h => h.command === definition.command))) present.push(name);
    else if (related.length) review.push(name);
    else append[name] = [{ ...(matcher && { matcher }), hooks: [definition] }];
  }
  return { disabled: settings.disableAllHooks ?? false, present, review, append };
}
