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
const account = z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z0-9-]+\.iam\.gserviceaccount\.com$/);
export const server = z.strictObject({
  ownerUid: z.string().regex(/^[\w-]{0,128}$/), pushEnabled: z.boolean(),
  serviceAccounts: z.strictObject({ ingest: account, owner: account, delivery: account, maintenance: account }),
});

export function deploySettings(project: string, input: unknown, client: unknown, config: unknown) {
  const t = production.safeParse(input), w = web.safeParse(client), s = server.safeParse(config);
  const invalid = new Error("配備先または設定が不正です");
  if (!t.success || !w.success || !s.success) throw invalid;
  const accounts = Object.values(s.data.serviceAccounts);
  const { projectId, region } = t.data;
  if (project !== projectId || projectId !== w.data.projectId || w.data.authDomain !== projectId + ".firebaseapp.com" ||
    !/^AIza[\w-]{35}$/.test(w.data.apiKey) || !/^[1-9]\d+$/.test(w.data.messagingSenderId) ||
    !new RegExp("^1:" + w.data.messagingSenderId + ":web:[a-f0-9]+$").test(w.data.appId) ||
    accounts.some(a => !a.endsWith("@" + project + ".iam.gserviceaccount.com")) || new Set(accounts).size !== 4 ||
    s.data.pushEnabled && (!s.data.ownerUid || !w.data.vapidPublicKey)) throw invalid;
  return {
    client: { ...w.data, region },
    env: {
      BOARD_REGION: region, BOARD_OWNER_UID: s.data.ownerUid, BOARD_WEB_ORIGIN: "https://" + w.data.authDomain,
      BOARD_PUSH_ENABLED: String(s.data.pushEnabled),
      ...Object.fromEntries(Object.entries(s.data.serviceAccounts).map(([k, v]) => ["BOARD_" + k.toUpperCase() + "_SERVICE_ACCOUNT", v])),
    },
  };
}

export function endpoint(t: Target, api: "ingest" | "owner") {
  return "https://" + t.region + "-" + t.projectId + ".cloudfunctions.net/" + api + "/v1/";
}
