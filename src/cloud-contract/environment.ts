import { z } from "zod";

export const demo = "demo-worktree-board";
const plain = z.string().regex(/^[a-zA-Z0-9_:.@-]+$/);
export const target = z.strictObject({
  projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
  region: z.string().regex(/^[a-z]+-[a-z]+\d$/),
});
export type Target = z.infer<typeof target>;
export const production = target.refine(t => !/^(?:demo-|example|replace|your-)/.test(t.projectId));
export const web = z.strictObject({
  projectId: target.shape.projectId, apiKey: plain, authDomain: plain, appId: plain,
  messagingSenderId: z.string().regex(/^\d+$/), vapidPublicKey: z.string().regex(/^(?:B[\w-]{86})?$/),
});

export function endpoint(t: Target, api: "ingest" | "owner") {
  return "https://" + t.region + "-" + t.projectId + ".cloudfunctions.net/" + api + "/v1/";
}
