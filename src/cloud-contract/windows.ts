import { z } from "zod";
import { allowedText, replace2 } from "./progress.ts";
import { fields, id, limit, rows, signals, time } from "./sync.ts";
import { options } from "./view.ts";

const positive = z.int().positive();
export const scope = z.strictObject({ boardId: id, pc: id, generation: positive, slot: id, epoch: positive });
export type Scope = z.infer<typeof scope>;
export const access = scope.extend({ fields, options });
export type Access = z.infer<typeof access>;
// 報告由来の候補だけが作業の版を持つ。稼働イベントで検証や完了を代用できないようにする。
export const candidates = signals.refine(items => items.every(s => {
  if (s.kind === "verification_failed") return !!s.taskId && s.verification === "failed";
  if (["on_hold", "awaiting_review", "awaiting_test", "done", "awaiting_merge", "cancelled"].includes(s.kind)) {
    return !!s.taskId && s.stage === s.kind;
  }
  return !s.taskId;
}));
export const snapshot = scope.extend({
  v: z.literal(3), kind: z.literal("snapshot"), seq: positive, capturedAt: time,
  quality: z.enum(["complete", "partial"]), rows, details: replace2.shape.details, signals: candidates.optional(),
}).refine(s => !s.details || s.details.length === s.rows.length &&
  s.details.every((d, i) => d.placeId === s.rows[i]?.placeId));
export type Snapshot = z.infer<typeof snapshot>;

export function packetId(s: Pick<Snapshot, "slot" | "epoch" | "kind" | "seq">) {
  return [s.slot, s.epoch, s.kind, s.seq].join("_");
}

export function matches(s: Scope, target: Scope) {
  return s.boardId === target.boardId && s.pc === target.pc && s.generation === target.generation
    && s.slot === target.slot && s.epoch === target.epoch;
}

// 保存前、再送前、受信確定時に同じ制限を用いる。未知の項目や不正な UTF-8 は拒否する。
export function decodeSnapshot(bytes: Uint8Array, grant: Access): Snapshot | null {
  if (!bytes.length || bytes.length > limit) return null;
  try {
    const value = snapshot.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    if (!matches(value, grant) || value.details && !grant.options.includes("detail")
      || value.rows.some(r => !allowedText(grant.fields, r.text))) return null;
    return value;
  } catch { return null; }
}
