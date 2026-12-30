import { z } from "zod";
import { alias, digest, id } from "./sync.ts";
import { permission, type Permission } from "./view.ts";

export const autoProject = z.strictObject({
  deviceId: id, slotId: id, match: digest.nullable(), name: alias, existing: z.boolean(),
});
export const autoResult = z.strictObject({ slot: permission.nullable() });
export const extension = z.enum(["text", "history"]);
export const extensions = z.array(extension).max(2);
export type Extension = z.infer<typeof extension>;
export const scopeRequest = z.strictObject({ deviceId: id });
export const scopeResult = z.strictObject({ extra: extensions, slots: z.array(id).max(16) });
export function standard(slotId: string, extra: Extension[] = []): Permission {
  const grant: Permission = { slotId, fields: ["title", "branch", "target"], options: ["detail", "timeline"], rows: 0, omitted: 0 };
  if (extra.includes("text")) grant.fields.push("next", "checked", "remaining");
  if (extra.includes("history")) grant.options.push("projectGraph", "worktreeGraph", "subject", "author", "refs", "oid");
  return grant;
}

export function allowedScope(slot: Permission) {
  const extra: Extension[] = [];
  if (slot.fields.includes("next")) extra.push("text");
  if (slot.options.includes("projectGraph")) extra.push("history");
  return standard(slot.slotId, extra);
}
