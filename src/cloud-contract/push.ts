import { z } from "zod";
import { alias, digest, id, time, unique } from "./sync.ts";
import { kind, type Kind } from "./notices.ts";

const hour = z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/);
const zone = z.string().max(80).refine(value => {
  try { new Intl.DateTimeFormat("ja", { timeZone: value }); return true; } catch { return false; }
});
export const preferences = z.strictObject({
  devices: z.array(id).max(5).refine(unique), groups: z.array(id).max(80).refine(unique),
  kinds: z.array(kind.exclude(["test"])).max(16).refine(unique),
  quiet: z.strictObject({ start: hour, end: hour, zone }).nullable(),
});
export type Preferences = z.infer<typeof preferences>;
export const defaults: Preferences = {
  devices: [], groups: [], quiet: null, kinds: ["permission", "failed", "verification_failed", "on_hold",
    "decision", "awaiting_review", "awaiting_test", "done", "missing"],
};
const fid = z.string().regex(/^[cdef][\w-]{21}$/);
export const subscribe = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("enable"), id, name: alias, fid }),
  z.strictObject({ action: z.literal("refresh"), id, fid, generation: z.int().positive() }),
  z.strictObject({ action: z.literal("settings"), id, name: alias, settings: preferences }),
  z.strictObject({ action: z.literal("disable"), id }),
]);
export const targetDevice = z.strictObject({ id });
export const registered = z.strictObject({
  id, name: alias, settings: preferences, generation: z.int().positive(), updatedAt: time,
});
export type Registered = z.infer<typeof registered>;
export const list = z.strictObject({ enabled: z.boolean(), items: z.array(registered).max(5) });
export const payload = z.strictObject({ v: z.literal("1"), id: digest });

export function allowed(settings: Preferences, type: Kind, device: string | null, group: string | null, now: number) {
  if (type === "test") return true;
  if (!settings.kinds.includes(type) || device && settings.devices.length && !settings.devices.includes(device) ||
    group && settings.groups.length && !settings.groups.includes(group)) return false;
  const q = settings.quiet;
  if (!q) return true;
  const local = new Intl.DateTimeFormat("en-GB", { timeZone: q.zone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" }).format(now);
  return !(q.start <= q.end ? local >= q.start && local < q.end : local >= q.start || local < q.end);
}
