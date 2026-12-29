import { z } from "zod";
import { alias, fields, health, id, registration, rows, time, unique } from "./sync.ts";

export const group = z.strictObject({ groupId: id, name: alias });
export const editGroup = group.partial({ groupId: true });
export const grant = z.strictObject({
  registration, name: alias, groups: z.record(id, id),
}).refine(v => Object.keys(v.groups).length === v.registration.slots.length &&
  v.registration.slots.every(s => v.groups[s.slotId]));
export const revoke = z.strictObject({ deviceId: id, slotId: id.optional() });
export const slotInfo = z.strictObject({
  groupId: id, fields, version: z.int().nonnegative(), health, receivedAt: time.nullable(), skew: z.boolean(),
});
export type Slot = z.infer<typeof slotInfo>;
export const deviceInfo = z.strictObject({
  deviceId: id, name: alias, slots: z.record(id, slotInfo), lastSeen: time.nullable(),
});
export type Device = z.infer<typeof deviceInfo>;
export const summary = z.strictObject({
  now: time, groups: z.array(group), devices: z.array(deviceInfo),
  unread: z.int().nonnegative(), deleting: z.array(id),
});
export type Summary = z.infer<typeof summary>;
export const slotQuery = z.array(id).min(1).max(8).refine(unique);
export const snapshot = z.strictObject({
  slotId: id, deviceId: id, groupId: id, version: z.int().positive(), receivedAt: time, capturedAt: time,
  quality: z.enum(["partial", "complete"]), rows,
});
export type Snapshot = z.infer<typeof snapshot>;
