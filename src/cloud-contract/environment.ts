import { z } from "zod";

export const demo = "demo-worktree-board";
const plain = z.string().regex(/^[a-zA-Z0-9_:.@-]+$/);
export const target = z.strictObject({
  projectId: z.string().regex(/^[a-z][a-z0-9-]{4,28}[a-z0-9]$/),
  region: z.string().regex(/^[a-z]+-[a-z]+\d$/),
});
export type Target = z.infer<typeof target>;
export const production = target.refine(t => !/^(?:demo-|example|replace|your-)/.test(t.projectId));
// 公開先は信頼済みの接続先ファイルからのみ受け取る。URL やポート、標準ドメインは許可しない。
export const boardDomain = z.string().max(253)
  .regex(/^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/)
  .refine(name => !/(?:^|\.)(?:firebaseapp\.com|web\.app|hosted\.app|run\.app|cloudfunctions\.net|localhost)$/.test(name));
export const boardTarget = production.safeExtend({ boardDomain });
// 旧 PC の接続先を読み込むときだけ、ドメインの未設定を許す。
export const savedTarget = production.safeExtend({ boardDomain: boardDomain.optional() });
export const demoOrigin = "http://127.0.0.1:15000";
export function boardOrigin(domain: string) {
  return "https://" + boardDomain.parse(domain);
}
export const web = z.strictObject({
  projectId: target.shape.projectId, apiKey: plain, authDomain: plain, appId: plain,
  messagingSenderId: z.string().regex(/^\d+$/), vapidPublicKey: z.string().regex(/^(?:B[\w-]{86})?$/),
});

export function endpoint(t: Target, api: "ingest" | "owner") {
  return "https://" + t.region + "-" + t.projectId + ".cloudfunctions.net/" + api + "/v1/";
}
