import { z } from "zod";
import { boardOrigin, boardTarget, web } from "../src/cloud-contract/environment.ts";

const account = z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]@[a-z0-9-]+\.iam\.gserviceaccount\.com$/);
export const server = z.strictObject({
  ownerUid: z.string().regex(/^[\w-]{0,128}$/), pushEnabled: z.boolean(),
  windowsRequired: z.boolean().default(false),
  v2Enabled: z.boolean().default(true), historyEnabled: z.boolean().default(true), managementEnabled: z.boolean().default(true),
  serviceAccounts: z.strictObject({ ingest: account, owner: account, delivery: account, maintenance: account }),
});

export function deploySettings(project: string, input: unknown, client: unknown, config: unknown) {
  const t = boardTarget.safeParse(input), w = web.safeParse(client), s = server.safeParse(config);
  const invalid = new Error("配備先または設定が不正です");
  if (!t.success || !w.success || !s.success) throw invalid;
  const accounts = Object.values(s.data.serviceAccounts);
  const { projectId, region, boardDomain } = t.data;
  if (project !== projectId || projectId !== w.data.projectId || w.data.authDomain !== boardDomain ||
    !/^AIza[\w-]{35}$/.test(w.data.apiKey) || !/^[1-9]\d+$/.test(w.data.messagingSenderId) ||
    !new RegExp("^1:" + w.data.messagingSenderId + ":web:[a-f0-9]+$").test(w.data.appId) ||
    accounts.some(a => !a.endsWith("@" + project + ".iam.gserviceaccount.com")) || new Set(accounts).size !== 4 ||
    s.data.pushEnabled && (!s.data.ownerUid || !w.data.vapidPublicKey)) throw invalid;
  return {
    windowsRequired: s.data.windowsRequired, target: t.data,
    client: { ...w.data, region },
    env: {
      BOARD_REGION: region, BOARD_OWNER_UID: s.data.ownerUid, BOARD_WEB_ORIGIN: boardOrigin(boardDomain),
      BOARD_V2_ENABLED: String(s.data.v2Enabled), BOARD_HISTORY_ENABLED: String(s.data.historyEnabled),
      BOARD_MANAGEMENT_ENABLED: String(s.data.managementEnabled),
      BOARD_PUSH_ENABLED: String(s.data.pushEnabled),
      ...Object.fromEntries(Object.entries(s.data.serviceAccounts).map(([k, v]) => ["BOARD_" + k.toUpperCase() + "_SERVICE_ACCOUNT", v])),
    },
  };
}
