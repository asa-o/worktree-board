import { z } from "zod";
import { extension, extensions } from "./automatic.ts";
import { alias, id, unique } from "./sync.ts";
import { viewerEmail, viewerLimit, viewerList } from "./viewers.ts";

export const migration = z.strictObject({ remove: z.array(id).max(viewerLimit).refine(unique) });
export const action = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("add") }),
  z.strictObject({ kind: z.literal("extend"), field: extension }),
  z.strictObject({ kind: z.literal("remove"), id }),
  z.strictObject({ kind: z.literal("disable"), deviceId: id }),
  z.strictObject({ kind: z.literal("link"), deviceId: id, slotId: id, group: z.union([id, z.literal("separate"), z.literal("reset")]) }),
  z.strictObject({ kind: z.literal("rename"), deviceId: id, name: alias }),
  z.strictObject({ kind: z.literal("erase"), deviceId: id }),
]);
export type Action = z.infer<typeof action>;
export const confirmed = z.strictObject({ ticket: id, token: z.string().min(1).max(8192).optional() });
export const account = z.strictObject({ id, email: viewerEmail, devices: z.array(alias), notifications: z.array(alias) });
export const personalInfo = z.strictObject({
  extra: extensions, personal: z.boolean(), owner: z.boolean(), legacy: viewerList, accounts: z.array(account), unknown: z.array(alias),
});
export type PersonalInfo = z.infer<typeof personalInfo>;
