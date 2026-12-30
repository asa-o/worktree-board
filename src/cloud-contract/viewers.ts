import { z } from "zod";
import { id } from "./sync.ts";

export const viewerLimit = 50;
export const viewerEmail = z.string().trim().toLowerCase().pipe(z.email().max(254));
export const editViewer = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), email: viewerEmail }),
  z.strictObject({ action: z.literal("remove"), id }),
]);
export const viewerList = z.array(z.strictObject({ id, email: viewerEmail, linked: z.boolean() })).max(viewerLimit);
export type EditViewer = z.infer<typeof editViewer>;
export type Viewer = z.infer<typeof viewerList>[number];
