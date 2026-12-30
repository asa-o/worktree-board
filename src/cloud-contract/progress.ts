import { z } from "zod";
import { activity, id, limit, packet, row, time, unique, type Row } from "./sync.ts";
import { snapshot } from "./owner.ts";
import type { Permission } from "./view.ts";

const count = z.int().nonnegative();
export const status = activity.extend({
  state: z.enum([...activity.shape.state.options, "awaiting_answer", "awaiting_action", "question_handled", "action_handled"]),
  awaitingReply: z.boolean(),
});
export const extra = z.strictObject({
  placeId: id, activity: z.array(status).max(64), last: time.nullable(),
  basis: z.enum(["report", "git", "activity", "commit", "unknown"]),
  wait: z.enum(["action", "codex", "claude"]).nullable(),
  ahead: count.nullable(), behind: count.nullable(), tracking: z.enum(["same", "different", "unknown"]),
  detached: z.boolean(),
});
export type Extra = z.infer<typeof extra>;
const details = z.array(extra).max(200).refine(items => unique(items.map(i => i.placeId))).nullable();
export const replace2 = packet.options[0].extend({ v: z.literal(2), details })
  .refine(p => !p.details || p.details.length === p.rows.length && p.details.every((d, i) => d.placeId === p.rows[i]?.placeId));
export const wire = z.union([packet, replace2]);
export type Wire = z.infer<typeof wire>;
export const snapshot2 = snapshot.extend({ details: details.optional() });

export function decodeWire(bytes: Uint8Array) {
  if (bytes.length > limit) return null;
  try { return wire.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes))); }
  catch { return null; }
}

export const eventLimit = 128 * 1024;
export const milestone = z.strictObject({
  id, placeId: id, at: time, order: z.int().positive(),
  kind: z.enum(["initial", "report", "handoff", "activity", "git", "gap"]),
  task: row.shape.task.optional(), text: row.shape.text, activity: row.shape.activity.optional(),
  git: row.shape.git.optional(), detail: extra.optional(),
});
export type Milestone = z.infer<typeof milestone>;
export const events = z.strictObject({
  v: z.literal(2), deviceId: id, slotId: id,
  items: z.array(milestone).min(1).max(20).refine(items => unique(items.map(i => i.id))),
});
export const timelineQuery = z.strictObject({ slotId: id, placeId: id, cursor: id.optional() });
export const timeline = z.strictObject({ items: z.array(milestone).max(20), next: id.nullable() });

export function allowedText(fields: string[], text: Row["text"]) {
  return Object.keys(text ?? {}).every(k => fields.includes(k));
}
export function allowedEvent(grant: Permission, value: Milestone) {
  return grant.options.includes("timeline") && allowedText(grant.fields, value.text) &&
    (!value.detail || grant.options.includes("detail") && value.detail.placeId === value.placeId);
}
