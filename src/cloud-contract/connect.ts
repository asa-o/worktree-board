import { z } from "zod";
import { digest, id } from "./sync.ts";

export const invitation = z.strictObject({
  ticket: id, deviceId: id, digest, expires: z.int().positive(), scope: z.literal("standard-v1"),
});
export type Invitation = z.infer<typeof invitation>;
export const connected = z.strictObject({ matchKey: z.string().regex(/^[\w-]{43}$/) });
