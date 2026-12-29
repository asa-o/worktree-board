import { z } from "zod";
import { id, safe, textFields, time, unique } from "./sync.ts";
import type { Permission } from "./view.ts";

export const pageLimit = 256 * 1024;
export const graphKind = z.enum(["projectGraph", "worktreeGraph"]);
const count = z.int().nonnegative();
const target = { slotId: id, kind: graphKind, placeId: id.optional() };
const valid = (v: { kind: string; placeId?: string | undefined }) => (v.kind === "worktreeGraph") === !!v.placeId;
export const root = z.strictObject({ ...target, version: id }).refine(valid);
export const roots = z.strictObject({ deviceId: id, slotId: id, project: id.optional(), places: z.record(id, id) })
  .refine(r => Object.keys(r.places).length <= 200);
export const lookup = z.strictObject({ ...target, cursor: id.optional() }).refine(valid);
export const query = z.strictObject({ ...lookup.shape, refresh: z.boolean().optional() }).refine(valid)
  .refine(q => !q.cursor || !q.refresh);
export type Query = z.infer<typeof query>;
export const poll = z.strictObject({ deviceId: id });
export const job = z.strictObject({ ...root.shape, offset: count, requestId: id, lease: id, until: time }).refine(valid);
export type Job = z.infer<typeof job>;
export const graphCommit = z.strictObject({
  id, parents: z.array(id).max(512), committedAt: time,
  oid: z.string().regex(/^(?!0+$)(?:[0-9a-f]{40}|[0-9a-f]{64})$/).optional(),
  subject: safe(240).optional(), author: safe(100).optional(),
  refs: z.array(z.strictObject({ kind: z.enum(["branch", "remote", "tag", "detached"]), name: textFields.branch })).max(1024).optional(),
});
export type GraphCommit = z.infer<typeof graphCommit>;
export const graphPage = z.strictObject({
  commits: z.array(graphCommit).max(100).refine(list => unique(list.map(c => c.id))),
  more: z.boolean(), shallow: z.boolean(), omitted: count,
}).refine(page => !page.more || page.commits.length > 0);
export type GraphPage = z.infer<typeof graphPage>;
export const result = z.enum(["changed", "failed", "unavailable", "oversized"]);
export const submission = z.strictObject({ deviceId: id, job, page: graphPage.optional(), error: result.optional() })
  .refine(s => !!s.error !== !!s.page);
export type Submission = z.infer<typeof submission>;
export const answer = z.discriminatedUnion("status", [
  z.strictObject({ status: z.literal("ready"), page: graphPage, version: id, at: time, next: id.nullable() }),
  z.strictObject({ status: z.literal("pending"), id, expires: time }),
  z.strictObject({ status: z.enum(["missing", "waiting", "offline", "expired", ...result.options]) }),
]);
export function permitted(grant: Permission, q: Query, page?: GraphPage) {
  return grant.slotId === q.slotId && grant.options.includes(q.kind) && (!page || page.commits.every(c =>
    (["oid", "subject", "author", "refs"] as const).every(k => c[k] === undefined ||
      grant.options.includes(k) && (k !== "refs" || q.kind === "projectGraph"))));
}
