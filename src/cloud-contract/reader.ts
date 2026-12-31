import { z } from "zod";
import { alias, digest, id, rows, signal, time, unique } from "./sync.ts";
import { allowedEvent, allowedText, milestone, replace2 } from "./progress.ts";
import { access, candidates, type Access } from "./windows.ts";
import { graphKind, graphPage, pageLimit, permitted } from "./graph.ts";

// Firestore の時刻は読み込み境界で UTC のミリ秒表記に統一。ボードと枠の ID はパスから補う。
export const listing = access.omit({ boardId: true }).extend({ name: alias, group: id, project: alias });
export type Listing = z.infer<typeof listing>;
export const directory = z.strictObject({
  v: z.literal(3), revision: z.int().positive(), slots: z.array(listing),
}).refine(({ slots }) => {
  const machines = new Map<string, Listing>(), groups = new Map<string, string>(), counts = new Map<string, number>();
  for (const s of slots) {
    const pc = machines.get(s.pc);
    if (pc && (s.name !== pc.name || s.generation !== pc.generation) ||
        groups.has(s.group) && groups.get(s.group) !== s.project) return false;
    machines.set(s.pc, s);
    groups.set(s.group, s.project);
    counts.set(s.pc, (counts.get(s.pc) ?? 0) + 1);
    if (counts.get(s.pc)! > 16) return false;
  }
  return unique(slots.map(s => s.slot));
});
export const pulse = z.strictObject({ generation: z.int().positive(), receivedAt: time });
const version = z.string().regex(/^[0-9a-f-]{36}_[1-9][0-9]{0,15}_snapshot_[1-9][0-9]{0,15}$/);
const common = z.strictObject({
  v: z.literal(3), pc: id, generation: z.int().positive(), epoch: z.int().positive(), version, expiresAt: time,
});
const link = z.strictObject({ id, expiresAt: time });
const noticeLink = link.extend({ id: digest });
export const sharedNotice = common.extend({
  slot: id, id: digest, signal, historyOnly: z.boolean(), createdAt: time, readAt: time.nullable(),
  previous: noticeLink.nullable(),
}).refine(n => candidates.safeParse([n.signal]).success);
export type SharedNotice = z.infer<typeof sharedNotice>;
export const publication = common.extend({
  quality: z.enum(["complete", "partial"]), rows, capturedAt: time, receivedAt: time, skew: z.boolean(),
  attemptedAt: time.optional(), heads: z.record(id, link).optional(), noticeHead: noticeLink.nullable().optional(),
});
export type Publication = z.infer<typeof publication>;
export const detail = common.extend({ details: replace2.shape.details.unwrap() });
export const event = common.extend({ item: milestone, previous: link.nullable() });
export const graph = common.extend({
  kind: graphKind, placeId: id.nullable(), cursor: id.nullable(), next: id.nullable(), root: id, at: time, page: graphPage,
}).refine(p => (p.kind === "worktreeGraph") === !!p.placeId && p.page.more === !!p.next &&
  new TextEncoder().encode(JSON.stringify(p.page)).length <= pageLimit);
export type Graph = z.infer<typeof graph>;
export const pointer = z.strictObject({ slot: id, version });
export const place = pointer.extend({ placeId: id });
export const timelineRead = place.extend({ cursor: id.nullable() });
export const noticesRead = pointer.extend({ cursor: digest.nullable() });
export const graphRead = pointer.extend({ kind: graphKind, placeId: id.nullable(), cursor: id.nullable() })
  .refine(p => (p.kind === "worktreeGraph") === !!p.placeId);
export type GraphRead = z.infer<typeof graphRead>;
export const pageRequest = z.strictObject({
  v: z.literal(3), boardId: id, pc: id, generation: z.int().positive(), epoch: z.int().positive(),
  query: graphRead, requestId: id, expiresAt: time, lease: id, until: time,
});
export type PageRequest = z.infer<typeof pageRequest>;
export const pageResult = z.strictObject({ root: id, next: id.nullable(), page: graphPage })
  .refine(p => p.page.more === !!p.next && new TextEncoder().encode(JSON.stringify(p)).length <= pageLimit);
export type PageResult = z.infer<typeof pageResult>;
export const pageId = (q: GraphRead) => q.cursor ?? q.version + "_" + (q.placeId ?? "project");

export function valid(s: Listing, d: z.infer<typeof common>, now: number) {
  const prefix = s.slot + "_" + s.epoch + "_snapshot_";
  return d.pc === s.pc && d.generation === s.generation && d.epoch === s.epoch &&
    d.version.startsWith(prefix) && Number.isSafeInteger(Number(d.version.slice(prefix.length))) && Date.parse(d.expiresAt) > now;
}
export function allowedRows(s: Pick<Access, "fields">, doc: Publication) {
  return doc.rows.every(r => allowedText(s.fields, r.text)) &&
    Object.keys(doc.heads ?? {}).every(place => doc.rows.some(r => r.placeId === place));
}
export const permissionFor = (s: Pick<Access, "slot" | "fields" | "options">) =>
  ({ slotId: s.slot, fields: s.fields, options: s.options, omitted: 0, rows: 0 });
export function allowedHistory(s: Listing, item: z.infer<typeof event>, placeId: string) {
  return item.item.placeId === placeId && allowedEvent(permissionFor(s), item.item);
}
export function allowedPage(s: Listing, p: Graph, q: GraphRead) {
  return q.slot === s.slot && p.version === q.version && p.cursor === q.cursor &&
    p.kind === q.kind && p.placeId === q.placeId && permitted(permissionFor(s), { slotId: s.slot, kind: p.kind }, p.page);
}
