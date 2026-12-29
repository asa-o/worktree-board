import { randomUUID } from "node:crypto";
import { mkdirSync, renameSync, rmdirSync, statSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { activityEvent, turnRef, type ActivityEvent, type Source } from "../contracts.ts";
import { digest, directory, loadCatalog, publish, readFile, recordFailure } from "./files.ts";
import { locate } from "./locate.ts";

const kinds = {
  SessionStart: "session.started", SessionEnd: "session.ended", UserPromptSubmit: "turn.started",
  PostToolUse: "tool.used", PostToolUseFailure: "tool.failed", PermissionRequest: "permission.requested",
  Stop: "turn.stopped", StopFailure: "turn.failed", Interrupt: "turn.interrupted",
  SubagentStart: "child.started", SubagentStop: "child.stopped",
} as const;
const key = z.string().min(1).max(512).refine(value => value.trim().length > 0);
const input = z.object({
  hook_event_name: z.enum(Object.keys(kinds) as (keyof typeof kinds)[]),
  cwd: z.string().min(1).max(4096), session_id: key,
  event_id: key.nullish(), turn_id: key.nullish(), tool_use_id: key.nullish(),
  agent_id: key.nullish(), subagent_id: key.nullish(), parent_session_id: key.nullish(),
  is_subagent: z.boolean().optional(),
});
const cursor = z.strictObject({
  ordinal: z.int().nonnegative(), at: z.string(), turn: turnRef.nullable(),
  ambiguous: z.boolean(), lastStart: z.string().nullable(),
});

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

export async function receive(root: string, product: Source, raw: unknown, observedAt = new Date().toISOString()) {
  const parsed = input.safeParse(raw);
  if (!parsed.success) return;
  const value = parsed.data;
  const kind = kinds[value.hook_event_name];
  if (product === "codex" && (kind === "tool.failed" || kind === "turn.failed")) return;
  let catalog;
  try {
    catalog = loadCatalog(root);
  } catch {
    return;
  }
  const place = await locate(catalog, value.cwd).catch(() => undefined);
  if (!place) return;
  const salt = catalog.salt;
  const session = (...ids: string[]): ActivityEvent["sessionKey"] => `session_${digest(salt, product, ...ids)}`;
  const agent = value.agent_id ?? value.subagent_id;
  const child = kind.startsWith("child.") || value.is_subagent || agent || value.parent_session_id;
  const parent = session(value.parent_session_id ?? value.session_id);
  const sessionKey = agent ? session(value.parent_session_id ?? value.session_id, agent) : session(value.session_id);
  const turn = value.turn_id ? digest(salt, sessionKey, value.turn_id) : null;
  const occurrence = value.event_id ?? (kind.startsWith("tool.") ? value.tool_use_id :
    kind.startsWith("turn.") ? turn : kind.startsWith("child.") ? agent : null);
  const event: ActivityEvent = {
    schemaVersion: 1, source: product, ...place, sessionKey, kind, observedAt,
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
      const state = statSync(target, { throwIfNoEntry: false }) ? cursor.parse(readFile(target, 2048)) :
        { ordinal: 0, at: "", turn: null, ambiguous: false, lastStart: null };
      numberEvent(event, state, salt);
      const checked = activityEvent.parse(event);
      publish(target, state);
      publish(join(folder, randomUUID() + ".ready"), checked);
      return checked;
    } finally {
      rmdirSync(lock);
    }
  } catch {
    recordFailure(root, product, "write");
  }
}
