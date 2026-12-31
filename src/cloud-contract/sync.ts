import { z } from "zod";
import { source, stage, verification } from "../contracts.ts";
import { reasons } from "../git/labels.ts";

export const id = z.uuidv4().refine(s => s === s.toLowerCase());
export const digest = z.string().regex(/^[0-9a-f]{64}$/);
export const time = z.iso.datetime({ precision: 3 });
const positive = z.int().positive();
const count = z.int().nonnegative();
const reporter = z.enum([...source.options, "user"]);
const result = verification.shape.status;
export const limit = 512 * 1024;

// 画面の表示用文字列とは独立に判定する。任意項目を信用しない。
const privateText = /[\p{Cc}\p{Cf}\\]|(?:[a-z]:|~|\.\.?)\/|:\/\/|@|www\.|(?:repo|task|turn|wt|session|evt|req)_[\w-]+|[a-f\d]{32,}|[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}|(?:password|secret|token|api[_ -]?key)\s*[:=]|bearer\s|-----begin|(?:sk-|gh[pousr]_|github_pat_|AIza|ya29\.|eyJ|AKIA)[\w.-]{8,}/iu;
export function safe(n: number, branch = false) {
  return z.string().refine(s => {
    const value = s.normalize("NFKC");
    return !!value.trim() && [...s].length <= n && !privateText.test(value) &&
      (branch ? !/(?:^\/|\/\/|[\s:]|^refs\/|\.\.)/.test(value) : !value.includes("/"));
  });
}
export const alias = safe(40);
export const textFields = {
  title: safe(80), branch: safe(200, true), target: safe(200, true),
  next: safe(400), checked: safe(400), remaining: safe(400),
};
export const field = z.enum(["title", "branch", "target", "next", "checked", "remaining"]);
export type Field = z.infer<typeof field>;
export const unique = (values: unknown[]) => new Set(values).size === values.length;
export const fields = z.array(field).max(6).refine(unique);
const slot = z.strictObject({ slotId: id, fields });
export const registration = z.strictObject({
  v: z.literal(1), deviceId: id, digest, slots: z.array(slot).min(1).max(16),
}).refine(p => unique(p.slots.map(s => s.slotId)));
export type Registration = z.infer<typeof registration>;

const task = z.strictObject({ taskId: id, revision: positive, source: reporter, stage, verification: result, reportedAt: time });
export const activity = z.strictObject({
  source, child: z.boolean(), count: positive, at: time,
  state: z.enum(["idle", "running", "permission", "stopped", "interrupted", "failed", "ended", "moved", "stale"]),
});
export const attention = z.enum([
  "conflicts", "multiple", "verification_failed", "pending", "permission", "awaiting_merge",
  "awaiting_review", "on_hold", "outside", "outdated", "head", "git", "missing", "stalled", "stale",
]);
export const row = z.strictObject({
  placeId: id, main: z.boolean(), presence: z.enum(["registered", "missing", "unavailable"]),
  observedAt: time, activity: z.array(activity).max(36), missingReport: z.boolean(), stalled: z.boolean(),
  attention: attention.nullable(), task: task.nullable(),
  issues: z.strictObject({ conflicts: count, pending: count, outdated: count }),
  git: z.strictObject({
    state: z.enum(["reference", "bare", "same", "included", "mapped", "candidate", "outside", "pending"]),
    reason: z.enum(Object.keys(reasons) as (keyof typeof reasons)[]).exclude(["inspecting"]),
    headCheck: z.enum(["same", "changed", "otherPlaceChanged", "unknown"]),
    changes: z.strictObject({ tracked: count, staged: count, unstaged: count, conflicts: count, untracked: count, renamed: count }).nullable(),
  }),
  text: z.strictObject(textFields).partial().optional(),
});
export type Row = z.infer<typeof row>;
export const signalKind = z.enum([
  "permission", "failed", "verification_failed", "on_hold", "decision", "awaiting_review", "awaiting_test",
  "done", "missing", "stopped", "awaiting_merge", "cancelled", "interrupted", "stalled",
]);
export const signal = z.strictObject({
  id, placeId: id, kind: signalKind, source: reporter, occurredAt: time, historyOnly: z.literal(true).optional(),
  ...task.omit({ reportedAt: true, source: true }).partial().shape,
}).refine(s => [s.stage, s.verification, s.revision].every(v => (v === undefined) === (s.taskId === undefined)));
export type Signal = z.infer<typeof signal>;
export const signals = z.array(signal).max(20).refine(list => unique(list.map(s => s.id)));
export const health = z.enum(["ok", "pending", "partial", "failed", "oversized"]);
export type Health = z.infer<typeof health>;
const common = { v: z.literal(1), deviceId: id, seq: positive, capturedAt: time };
export const rows = z.array(row).max(200).refine(list => unique(list.map(r => r.placeId)));
export const packet = z.discriminatedUnion("kind", [
  z.strictObject({ ...common, kind: z.literal("replace"), slotId: id, quality: z.enum(["complete", "partial"]),
    rows, signals }),
  z.strictObject({ ...common, kind: z.literal("pulse"), health: z.record(id, health).refine(m => Object.keys(m).length <= 16) }),
  z.strictObject({ ...common, kind: z.literal("retire"), slotId: id }),
]);
export type Packet = z.infer<typeof packet>;
export const receipt = z.strictObject({ acceptedSeq: positive, receivedAt: time, duplicate: z.boolean() });
export type Receipt = z.infer<typeof receipt>;

export function decode(bytes: Uint8Array) {
  if (!bytes.length || bytes.length > limit) return null;
  try {
    const parsed = packet.safeParse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes)));
    return parsed.success ? parsed.data : null;
  } catch { return null; }
}

// 送信 PC と配信直前の両方で最新の一覧に照らす。
export function checkSignal(s: Signal, list: Row[]): Signal {
  const r = list.find(v => v.placeId === s.placeId);
  let current = !!r;
  if (s.kind === "permission") current = !!r?.activity.some(a => a.source === s.source && !a.child && a.state === "permission");
  if (s.kind === "missing") current = !!r?.missingReport;
  if (s.kind === "stalled") current = !!r?.stalled;
  if (s.kind === "decision") current = !!(r?.issues.pending || r?.issues.conflicts);
  if (s.taskId) current = r?.task?.taskId === s.taskId && (s.kind === "verification_failed" ?
    r.task.verification === "failed" : r.task.stage === s.stage);
  return current ? s : { ...s, historyOnly: true };
}
