import { z } from "zod";
import { digest, fields, id, unique } from "./sync.ts";
import { grant, summary } from "./owner.ts";

export const optionLabels = {
  detail: "進捗の詳細・回答と操作の待ち・Git の差分件数",
  timeline: "現在からの進捗・稼働・Git の時系列",
  worktreeGraph: "作業場所の祖先（既存コミットを含む）",
  projectGraph: "プロジェクト全体の履歴（既存コミットを含む）",
  oid: "完全なコミット ID", subject: "件名", author: "作成者の表示名", refs: "全体履歴の参照名",
};
export const option = z.enum(Object.keys(optionLabels) as (keyof typeof optionLabels)[]);
export type Option = z.infer<typeof option>;
export const options = z.array(option).max(8).refine(unique).refine(list =>
  (!list.includes("refs") || list.includes("projectGraph")) &&
  (list.some(k => k === "projectGraph" || k === "worktreeGraph") || !list.some(k => ["oid", "subject", "author"].includes(k))));
export const permission = z.strictObject({ slotId: id, fields, options, rows: z.int().nonnegative(), omitted: z.int().nonnegative() });
export type Permission = z.infer<typeof permission>;
export const registration2 = z.strictObject({
  v: z.literal(2), deviceId: id, digest, slots: z.array(permission).min(1).max(16),
}).refine(p => unique(p.slots.map(s => s.slotId)));
export const grant2 = z.strictObject({ ...grant.shape, registration: registration2 })
  .refine(g => Object.keys(g.groups).length === g.registration.slots.length && g.registration.slots.every(s => g.groups[s.slotId]));
export const summary2 = summary.extend({ display: z.record(id, id).optional(), v: z.literal(2), history: z.boolean(), grants: z.record(id, permission) });
export const pairing = z.strictObject({ deviceId: id, slot: permission });
