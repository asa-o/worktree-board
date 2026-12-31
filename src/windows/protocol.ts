import { z } from "zod";
import type { Board } from "../board/model.ts";
import { registration, update } from "../board/service.ts";
import { repositoryId, worktreeId } from "../contracts.ts";
import { oid } from "../git/model.ts";

export const version = 2;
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
export const request = z.discriminatedUnion("op", [
  z.strictObject({ ...base, op: z.literal("hello"), args: empty }),
  z.strictObject({ ...base, op: z.literal("list_places"), args: z.strictObject({ history: z.boolean().optional() }) }),
  z.strictObject({ ...base, op: z.literal("rescan"), args: empty }),
  z.strictObject({ ...base, op: z.literal("add_project"), args: z.strictObject({ generation, revision, project: registration }) }),
  z.strictObject({ ...base, op: z.literal("edit_project"), args: z.strictObject({
    generation, revision, project: repositoryId, patch: update, place: z.strictObject(location).optional(),
  }) }),
  z.strictObject({ ...base, op: z.literal("read_place"), args: z.strictObject({ generation, ...location }) }),
  z.strictObject({ ...base, op: z.literal("recheck_place"), args: z.strictObject({ generation, ...location }) }),
  z.strictObject({ ...base, op: z.literal("list_commits"), args: z.strictObject({ generation, scope, page }) }),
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
  generation: string;
  revision: number;
  git: boolean;
  node: string;
  sqlite: string;
}

export type Place = { id: string; registration: number | null; head: string | null };
