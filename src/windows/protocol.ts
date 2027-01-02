import { z } from "zod";
import type { Board } from "../board/model.ts";
import type { OutsideSession } from "./outside.ts";
import { registration, update } from "../board/service.ts";
import { memoCommand } from "../board/memos.ts";
import { cleanupApproval } from "../board/removal.ts";
import { association, historyKey } from "../progress/store.ts";
import { boardReport, repositoryId, requestId, source, taskId, worktreeId } from "../contracts.ts";
import { inactivityDays, retention, oid } from "../git/model.ts";
import { graphRead, noticesRead, place, timelineRead } from "../cloud-contract/reader.ts";
import { operation, type LocalDevice } from "./enrollment.ts";

export const version = 19;
const chatTarget = z.union([
  z.strictObject({ source, key: z.string().regex(/^[a-f0-9]{8}$/) }),
  z.strictObject({ taskId, revision: z.int().positive() }),
  z.strictObject({ requestId }),
]);
export type ChatTarget = z.infer<typeof chatTarget>;
const choice = z.string().regex(/^[a-f0-9]{64}$/).optional();
export interface ChatChoices {
  reason: "ended" | "missing" | "multiple" | "archived";
  liveCount: number;
  historyCount: number;
  choices: { token: string; title: string; at: string | null }[];
}
export const maxRequest = 32 * 1024;
export const maxResponse = 4 * 1024 * 1024;
const base = { version: z.literal(version), id: z.int().positive() };
const generation = z.uuid();
const revision = z.int().nonnegative();
const rowId = z.union([worktreeId, z.string().regex(/^(ob|history)_[1-9]\d{0,18}$/)]);
const location = { id: rowId, registration: z.int().nonnegative().nullable(), head: oid.nullable() };
const scope = z.union([
  z.strictObject({ project: repositoryId }),
  z.strictObject({ ...location, id: worktreeId, head: oid, registration: z.int().nonnegative() }),
]);
const page = z.union([
  z.strictObject({ offset: z.literal(0) }),
  z.strictObject({ offset: z.int().positive().max(999999900).multipleOf(100), version: z.string().regex(/^[0-9a-f]{64}$/) }),
]);
const empty = z.strictObject({});
const setting = z.strictObject({ generation, product: source, kind: z.enum(["hooks", "mcp", "userMcp"]) });
const validSetting = (a: z.infer<typeof setting>) => a.kind !== "userMcp" || a.product === "claude";
export const request = z.discriminatedUnion("op", [
  z.strictObject({ ...base, op: z.literal("hello"), args: empty }),
  z.strictObject({ ...base, op: z.literal("manage_sharing"), args: z.strictObject({ generation, operation }) }),
  z.strictObject({ ...base, op: z.literal("list_places"), args: z.strictObject({ history: z.boolean().optional() }) }),
  z.strictObject({ ...base, op: z.literal("change_reader"), args: z.strictObject({
    generation, action: z.enum(["open", "close", "refresh"]),
  }) }),
  z.strictObject({ ...base, op: z.literal("read_shared"), args: z.strictObject({
    generation, offset: z.int().nonnegative().multipleOf(4), expected: revision.optional(),
  }) }),
  z.strictObject({ ...base, op: z.literal("read_shared_detail"), args: place.extend({ generation }) }),
  z.strictObject({ ...base, op: z.literal("read_timeline"), args: timelineRead.extend({ generation }) }),
  z.strictObject({ ...base, op: z.literal("read_notices"), args: noticesRead.extend({ generation }) }),
  z.strictObject({ ...base, op: z.literal("read_graph"), args: z.strictObject({ generation, query: graphRead }) }),
  z.strictObject({ ...base, op: z.literal("rescan"), args: empty }),
  z.strictObject({ ...base, op: z.literal("add_project"), args: z.strictObject({ generation, revision, project: registration }) }),
  z.strictObject({ ...base, op: z.literal("edit_project"), args: z.strictObject({
    generation, revision, project: repositoryId, patch: update, place: z.strictObject(location).optional(),
  }) }),
  z.strictObject({ ...base, op: z.literal("read_place"), args: z.strictObject({ generation, ...location }) }),
  z.strictObject({ ...base, op: z.literal("open_chat"), args: z.union([
    z.strictObject({ generation, ...location, target: chatTarget, choice }),
    z.strictObject({ generation, outside: z.uuid(), choice }),
  ]) }),
  z.strictObject({ ...base, op: z.literal("recheck_place"), args: z.strictObject({ generation, ...location }) }),
  z.strictObject({ ...base, op: z.literal("list_commits"), args: z.strictObject({ generation, scope, page }) }),
  z.strictObject({ ...base, op: z.literal("preview_integration"), args: z.union([
    z.strictObject({ generation, connect: z.enum(["all", "codex", "claude"]) }),
    setting.extend({
      backup: z.string().regex(/^[a-z.-]+\.wtb-[0-9a-f]{32}-[0-9a-f-]{36}\.bak$/).optional(),
    }).refine(validSetting),
  ]) }),
  z.strictObject({ ...base, op: z.literal("open_integration"), args: setting.refine(validSetting) }),
  z.strictObject({ ...base, op: z.literal("auto_relocate"), args: z.strictObject({ generation, enabled: z.boolean() }) }),
  z.strictObject({ ...base, op: z.literal("apply_integration"), args: z.strictObject({ generation, token: z.uuid() }) }),
  z.strictObject({ ...base, op: z.literal("correct_report"), args: z.strictObject({
    generation, taskId, report: boardReport.refine(r => !r.turnRef && !r.defer && !r.create),
  }) }),
  z.strictObject({ ...base, op: z.literal("change_link"), args: z.strictObject({
    generation, taskId: z.union([taskId, z.literal("new")]),
    decision: association.refine(v => v.action !== "archive" && v.action !== "undoArchive"),
  }) }),
  z.strictObject({ ...base, op: z.literal("change_question"), args: z.strictObject({
    generation, worktreeId, questionId: z.string().regex(/^[0-9a-f]{64}$/), handled: z.boolean(),
  }) }),
  z.strictObject({ ...base, op: z.literal("list_memos"), args: z.strictObject({
    generation, project: repositoryId.nullable(), offset: z.int().nonnegative().multipleOf(100).optional(),
  }) }),
  z.strictObject({ ...base, op: z.literal("change_memo"), args: z.strictObject({
    generation, project: repositoryId.nullable(), change: memoCommand,
  }) }),
  z.strictObject({ ...base, op: z.literal("archive_task"), args: z.strictObject({
    generation, taskId, place: z.strictObject(location),
    decision: association.refine(v => v.action === "archive" || v.action === "undoArchive"),
  }) }),
  z.strictObject({ ...base, op: z.literal("archive_place"), args: z.strictObject({
    generation, place: z.strictObject(location), action: z.enum(["archive", "restore"]),
  }) }),
  z.strictObject({ ...base, op: z.literal("set_retention"), args: z.strictObject({ generation, revision, retention }) }),
  z.strictObject({ ...base, op: z.literal("set_inactivity"), args: z.strictObject({ generation, revision, days: inactivityDays }) }),
  z.strictObject({ ...base, op: z.literal("preview_erasure"), args: z.strictObject({ generation, project: repositoryId }) }),
  z.strictObject({ ...base, op: z.literal("erase_records"), args: z.strictObject({
    generation, revision, project: repositoryId, confirmation: z.string().regex(/^[0-9a-f]{64}$/),
  }) }),
  z.strictObject({ ...base, op: z.literal("list_backups"), args: z.strictObject({ generation }) }),
  z.strictObject({ ...base, op: z.literal("create_backup"), args: z.strictObject({ generation, revision }) }),
  z.strictObject({ ...base, op: z.literal("restore_backup"), args: z.strictObject({ generation, backup: z.uuid() }) }),
  z.strictObject({ ...base, op: z.literal("preview_cleanup"), args: z.strictObject({
    generation, mode: z.enum(["single", "candidates", "residual"]), historyKey: historyKey.optional(),
    places: z.array(z.strictObject({ ...location, id: worktreeId })).min(1).max(100),
  }).refine(v => (v.mode === "single" ? v.places.length === 1 : !v.historyKey && (v.mode !== "residual" || v.places.length === 1)) &&
    new Set(v.places.map(p => p.id)).size === v.places.length) }),
  z.strictObject({ ...base, op: z.literal("cleanup_status"), args: z.strictObject({ generation, id: z.uuid() }) }),
  z.strictObject({ ...base, op: z.literal("confirm_cleanup"), args: z.strictObject({ generation, approval: cleanupApproval }) }),
  z.strictObject({ ...base, op: z.literal("shutdown"), args: empty }),
]);

// 初回の版・要求番号・操作を検査。照合後の入力ミスは要求単位で返す。
export const envelope = z.strictObject({ ...base, op: z.string(), args: z.unknown() });

export interface Change {
  generation: string;
  sequence: number;
  ids: string[];
}

export interface Places extends Board {
  outside: OutsideSession[];
  outsideFailed?: boolean;
  agentUpdate?: "updated" | "review" | undefined;
  device?: LocalDevice | undefined;
  sharing?: string;
  generation: string;
  revision: number;
  git: boolean;
  node: string;
  sqlite: string;
}

export type Place = { id: string; registration: number | null; head: string | null };
