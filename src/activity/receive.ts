import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { activityEvent, turnRef, type ActivityEvent, type Source } from "../contracts.ts";
import { digest, directory, loadCatalog, publish, readFile, recordFailure } from "./files.ts";
import { locate } from "./locate.ts";
import { asksForAction } from "./action.ts";
import { localPath } from "../git/storage.ts";
import { canonical } from "../git/inspect.ts";

const kinds = {
  SessionStart: "session.started", SessionEnd: "session.ended", UserPromptSubmit: "turn.started",
  PreToolUse: "question.waiting",
  PostToolUse: "tool.used", PostToolUseFailure: "tool.failed", PermissionRequest: "permission.requested",
  Stop: "turn.stopped", StopFailure: "turn.failed", Interrupt: "turn.interrupted",
  SubagentStart: "child.started", SubagentStop: "child.stopped",
} as const;
const key = z.string().min(1).max(512).refine(value => value.trim().length > 0);
const input = z.object({
  hook_event_name: z.enum(Object.keys(kinds) as (keyof typeof kinds)[]),
  cwd: z.string().min(1).max(4096), session_id: key,
  event_id: key.nullish(), turn_id: key.nullish(), tool_use_id: key.nullish(),
  tool_name: z.unknown().optional(),
  agent_id: key.nullish(), subagent_id: key.nullish(), parent_session_id: key.nullish(),
  is_subagent: z.boolean().optional(),
  last_assistant_message: z.unknown().optional(),
});
const cursor = z.strictObject({
  ordinal: z.int().nonnegative(), at: z.string(), turn: turnRef.nullable(),
  ambiguous: z.boolean(), lastStart: z.string().nullable(),
  question: z.object({ id: z.string().regex(/^[a-f0-9]{64}$/), blocking: z.boolean() }).optional(),
});

// 質問・回答の本文は読まない。非同期の PostToolUse は質問の表示で、同期のものは待ちの終了。
function codexQuestion(event: ActivityEvent, state: z.infer<typeof cursor>, previous: string | null,
  value: z.infer<typeof input>, salt: string) {
  if (event.uncertain || event.parentKey) return;
  const pending = state.question;
  if (previous !== state.turn) delete state.question;
  if (!previous || previous !== event.turnRef) {
    if (event.kind === "question.waiting") event.uncertain = "turn";
    return;
  }
  if (event.kind === "turn.started" && pending && !pending.blocking) {
    // 途中入力には開始と同じ turn_id が届く。開始の再送と同じIDで捨てない。
    event.kind = "question.resolved";
    event.eventId = `evt_${digest(salt, event.sessionKey, event.kind, pending.id)}`;
    delete state.question;
  } else if (value.tool_use_id && (event.kind === "question.waiting" || event.kind === "tool.used") &&
      (value.tool_name === "request_user_input" || value.tool_name === "request_user_input_async")) {
    const id = digest(salt, event.sessionKey, previous, value.tool_use_id);
    if (event.kind === "question.waiting") {
      state.question = { id, blocking: true };
    } else if (value.tool_name === "request_user_input_async") {
      state.question = { id, blocking: false };
      event.kind = "question.asked";
    } else if (pending?.blocking && pending.id === id) {
      delete state.question;
      event.kind = "question.resolved";
    }
  }
}

// Claude の Stop には質問専用のフラグがない。末尾の問いかけと、その後に選択肢だけが続く場合を拾う。
// 本文はこの場で破棄し、会話ファイルを読みに行かない。
function asksForReply(message: unknown) {
  if (typeof message !== "string") return false;
  const lines = message.slice(-4096).split("\n").map(line => line.trim()).filter(Boolean);
  const asks = (line: string) => {
    if (line.startsWith(">")) return false;
    const end = line.slice(-120).replace(/[*_~]+$/, "").trimEnd();
    if (/[?？]$|(?:ですか|ますか|ませんか|でしょうか|ましょうか|よろしいか)[。.]?$/.test(end)) return true;
    // 「何かあればお知らせください」など、任意の追加依頼を促す結びは除く。
    if (/(?:あれば|ありましたら|ございましたら|必要なら|お気軽に)[^。！？]{0,24}[。！!]?$/.test(end)) return false;
    return /(?:教えて|お知らせ|お聞かせ|選んで|お選び|ご回答|ご指定|ご返信|ご指示)(?:ください|下さい)[。！!]?$/.test(end) ||
      /(?:回答|返信|返事|指示)(?:をお待ちして(?:います|おります)|待ちです)[。！!]?$/.test(end);
  };
  if (asks(lines.at(-1) ?? "")) return true;
  const option = /^(?:[-*+]|(?:\d+|[A-Za-z])[.)、）]|[①-⑩])\s+/;
  let options = 0;
  while (option.test(lines.at(-1 - options) ?? "")) options++;
  return options >= 2 && asks(lines.at(-1 - options) ?? "");
}

// 同一セッションの発番から公開までを排他する。前のプロセスが強制終了した場合も復旧できる。
async function acquire(lock: string) {
  const until = performance.now() + 600;
  do {
    try {
      mkdirSync(lock, { mode: 0o700 });
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      const stat = statSync(lock, { throwIfNoEntry: false });
      if (stat && Date.now() - stat.mtimeMs > 5000) {
        const stale = lock + "." + randomUUID();
        try { renameSync(lock, stale); rmdirSync(stale); } catch { /* 別の受信が先に復旧した。 */ }
      }
      await delay(10);
    }
  } while (performance.now() < until);
  return false;
}

function numberEvent(event: ActivityEvent, state: z.infer<typeof cursor>, salt: string) {
  event.ordinal = ++state.ordinal;
  if (event.observedAt < state.at) event.uncertain ??= "order";
  if (event.uncertain) return;
  state.at = event.observedAt;
  if (event.kind === "turn.started") {
    const repeat = state.lastStart === event.eventId;
    if (!repeat) {
      // ターンIDなしで開始が重なった場合、どちらの終了か観測だけでは断定できない。
      state.ambiguous = !event.turnRef && state.turn !== null;
      state.turn = event.turnRef ?? `turn_${digest(salt, event.sessionKey, String(event.ordinal))}`;
      state.lastStart = event.eventId;
    }
    if (state.turn) event.turnRef = state.turn;
  } else if (event.kind === "session.ended") {
    if (!event.turnRef || event.turnRef === state.turn) {
      state.turn = null;
      state.ambiguous = false;
    }
  } else if (event.kind !== "session.started") {
    const terminal = ["turn.stopped", "turn.interrupted", "turn.failed"].includes(event.kind);
    if (!event.turnRef && terminal && (!state.turn || state.ambiguous)) {
      event.uncertain = "turn";
      // この終了をどちらの開始にも割り当てず、次の開始から独立した応答として数える。
      state.turn = null;
      state.ambiguous = false;
      return;
    }
    if (!event.turnRef && state.turn) event.turnRef = state.turn;
    if (terminal && event.turnRef === state.turn) state.turn = null;
  }
}

export type OutsideReceiver = (root: string, cwd: string, event: ActivityEvent, blocking: boolean | undefined) => void;

export async function receive(root: string, product: Source, raw: unknown, observedAt = new Date().toISOString(),
  outside?: OutsideReceiver) {
  const parsed = input.safeParse(raw);
  if (!parsed.success) return;
  const value = parsed.data;
  const kind = kinds[value.hook_event_name];
  const agent = value.agent_id ?? value.subagent_id;
  const child = kind.startsWith("child.") || value.is_subagent || agent || value.parent_session_id;
  if (kind === "question.waiting" && (product !== "codex" || value.tool_name !== "request_user_input" ||
      !value.turn_id || !value.tool_use_id || child)) return;
  if (product === "codex" && (kind === "tool.failed" || kind === "turn.failed")) return;
  let catalog;
  try {
    catalog = loadCatalog(root);
  } catch {
    return;
  }
  const place = await locate(catalog, value.cwd).catch(() => undefined);
  let cwd: string | undefined;
  if (!place) {
    if (!outside || !localPath(value.cwd)) return;
    try {
      cwd = canonical(value.cwd);
      if (!localPath(cwd) || !statSync(cwd).isDirectory()) return;
    } catch { return; }
  }
  const salt = catalog.salt;
  const session = (...ids: string[]): ActivityEvent["sessionKey"] => `session_${digest(salt, product, ...ids)}`;
  const parent = session(value.parent_session_id ?? value.session_id);
  const sessionKey = agent ? session(value.parent_session_id ?? value.session_id, agent) : session(value.session_id);
  const turn = value.turn_id ? digest(salt, sessionKey, value.turn_id) : null;
  const occurrence = value.event_id ?? (kind.startsWith("tool.") || kind === "question.waiting" ? value.tool_use_id :
    kind.startsWith("turn.") ? turn : kind.startsWith("child.") ? agent : null);
  const event: ActivityEvent = {
    schemaVersion: 1, source: product, ...(place ?? { worktreeId: "wt_outside" }), sessionKey, kind, observedAt,
    eventId: `evt_${occurrence ? digest(salt, sessionKey, kind, occurrence) : randomUUID()}`,
    ...(child && (parent !== sessionKey ? { parentKey: parent } : { uncertain: "role" as const })),
    ...(turn && { turnRef: `turn_${turn}` as const }),
  };
  try {
    const folder = directory(join(root, "inbox"));
    const target = join(directory(join(root, "cursors")), sessionKey + ".json");
    const lock = target + ".lock";
    if (!await acquire(lock)) return recordFailure(root, product, "busy");
    try {
      const state: z.infer<typeof cursor> = statSync(target, { throwIfNoEntry: false }) ? cursor.parse(readFile(target, 2048)) :
        { ordinal: 0, at: "", turn: null, ambiguous: false, lastStart: null };
      const previous = state.turn;
      const pendingReply = state.question?.blocking === false;
      numberEvent(event, state, salt);
      if (product === "codex") codexQuestion(event, state, previous, value, salt);
      // 通常の Stop と同じイベントID・終了処理を使い、照合できた親の通知だけを区別する。
      if (product === "claude" && kind === "turn.stopped" && !child && !event.uncertain &&
          asksForReply(value.last_assistant_message)) event.kind = "turn.question";
      if (product === "codex" && kind === "turn.stopped" && !child && !event.uncertain &&
          previous && event.turnRef === previous && asksForAction(value.last_assistant_message)) event.kind = "turn.action";
      const checked = activityEvent.parse(event);
      publish(target, state);
      if (!place) {
        // 未登録の場所に報告手順を注入せず、通常の受信箱にも送らない。
        const oldTurn = previous && checked.turnRef && previous !== checked.turnRef && kind !== "turn.started";
        if (cwd && !checked.uncertain && !oldTurn) {
          // Stop でカーソルから質問が消えても、同じ応答に残った非同期の質問は表示する。
          if (product === "codex" && checked.kind === "turn.stopped" && pendingReply &&
              previous && previous === checked.turnRef) checked.kind = "turn.question";
          outside?.(root, cwd, checked, state.question?.blocking);
        }
        return;
      }
      publish(join(folder, randomUUID() + ".ready"), checked);
      return checked;
    } finally {
      rmdirSync(lock);
    }
  } catch {
    recordFailure(root, product, "write");
  }
}
