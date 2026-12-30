import { z } from "zod";
import { id, rows, unique } from "./sync.ts";
import { snapshot2 } from "./progress.ts";

export const localSlot = z.strictObject({
  slotId: id, rows, details: snapshot2.shape.details,
}).refine(s => !s.details || s.details.length === s.rows.length && s.details.every((d, i) => d.placeId === s.rows[i]?.placeId));
export const liveView = z.strictObject({
  deviceId: id, paused: z.boolean(), slots: z.array(localSlot).max(16).refine(s => unique(s.map(v => v.slotId))),
});
export type LiveView = z.infer<typeof liveView>;
