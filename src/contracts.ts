import { z } from "zod";

export const source = z.enum(["claude", "codex"]);
export type Source = z.infer<typeof source>;

// 確実に判別できる形式を拒否する。秘密を含まないことの保証には使わない。
const sensitive = /(?:-----BEGIN [\w ]*PRIVATE KEY-----|(?:api[_-]?key|password|token|secret)\s*[:=]|\bbearer\s+\S+|(?:sk-|github_pat_|gh[pousr]_)[\w-]{12,}|:\/\/[^/\s]+:[^/\s]+@)/i;

export function safeSubject(text: string) {
  return sensitive.test(text) ? null : text.replace(/[\x00-\x1f\x7f]/g, " ").trim().slice(0, 500) || null;
}

// 製品の生のID・パス・コミットとは別の、ボード内で発行するID。
function id<const T extends string>(prefix: T) {
  return z.templateLiteral([prefix, "_", z.string().regex(/^[a-zA-Z0-9][a-zA-Z0-9_-]{0,79}$/)])
    .refine(value => !sensitive.test(value));
}
export const repositoryId = id("repo");
export const worktreeId = id("wt");
export const taskId = id("task");
export const turnRef = id("turn");
export const requestId = id("req");
export type RepositoryId = z.infer<typeof repositoryId>;
export type WorktreeId = z.infer<typeof worktreeId>;
export type TaskId = z.infer<typeof taskId>;

export const activityEvent = z.strictObject({
  schemaVersion: z.literal(1),
  eventId: id("evt"),
  source,
  sessionKey: id("session"),
  parentKey: id("session").optional(),
  ordinal: z.int().positive().optional(),
  uncertain: z.enum(["role", "turn", "order"]).optional(),
  pendingRepository: repositoryId.optional(),
  turnRef: turnRef.optional(),
  worktreeId,
  kind: z.enum([
    "session.started", "session.ended", "turn.started", "turn.stopped", "turn.question", "turn.action", "turn.interrupted",
    "question.asked", "question.waiting", "question.resolved",
    "turn.failed", "tool.used", "tool.failed", "permission.requested", "child.started", "child.stopped",
  ]),
  observedAt: z.iso.datetime({ precision: 3 }),
});
export type ActivityEvent = z.infer<typeof activityEvent>;

export const stage = z.enum([
  "unreported", "researching", "designing", "implementing", "awaiting_test", "testing",
  "awaiting_review", "reviewing", "awaiting_merge", "on_hold", "done", "cancelled",
]);
export type Stage = z.infer<typeof stage>;

const body = (limit = 400) => z.string().refine(text =>
  text.trim() !== "" && [...text].length <= limit && !/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/.test(text) && !sensitive.test(text))
  .meta({ minLength: 1, maxLength: limit });

export const verification = z.strictObject({
  status: z.enum(["unreported", "not_run", "running", "passed", "failed", "partial"]),
  checked: body().optional(),
  remaining: body().optional(),
});

export const boardReport = z.strictObject({
  requestId,
  turnRef: turnRef.optional(),
  worktreeId,
  taskId: taskId.optional(),
  create: z.literal(true).optional(),
  resume: z.literal(true).optional(),
  defer: z.literal(true).optional(),
  expectedRevision: z.int().nonnegative(),
  title: body(80),
  stage,
  next: body().optional(),
  verification: verification.optional(),
  head: z.string().regex(/^(?:[0-9a-f]{40}|[0-9a-f]{64})$/),
}).refine(input => input.create
  ? input.taskId === undefined && input.expectedRevision === 0 && !input.resume
  : input.taskId !== undefined && input.expectedRevision > 0
).refine(input => input.stage !== "on_hold" || input.next !== undefined)
  .refine(input => !input.resume || !["done", "cancelled"].includes(input.stage));
export type BoardReport = z.infer<typeof boardReport>;
