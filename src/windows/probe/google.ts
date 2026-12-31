import { join, isAbsolute } from "node:path";
import { z } from "zod";
import { directory, readFile } from "../../activity/files.ts";
import { savedTarget, web } from "../../cloud-contract/environment.ts";

const endpoint = "https://oauth2.googleapis.com/token";
const desktop = z.object({
  installed: z.object({
    project_id: z.string(),
    client_id: z.string().regex(/^\d+-[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/),
    client_secret: z.string().min(1).max(1024),
    token_uri: z.literal(endpoint),
    redirect_uris: z.array(z.string()).refine(list => list.includes("http://localhost")),
  }),
});

// 実認証だけが明示的に読む。Firebase の配備設定・サーバー設定・旧端末の資格は渡さない。
export function loginConfig(local: string) {
  try {
    if (!isAbsolute(local)) throw new Error();
    const base = directory(join(directory(join(local, "WorktreeBoard")), "firebase"));
    const shared = directory(join(base, "production"));
    const target = savedTarget.parse(readFile(join(shared, "firebase-target.json"), 16384));
    const site = web.parse(readFile(join(shared, "firebase-web.json"), 16384));
    const { installed } = desktop.parse(readFile(join(directory(join(base, "windows")), "google-desktop.json"), 16384));
    // 旧構成では認証ドメインに同じプロジェクトの既定値を使う。実際の接続先には使用しない。
    const domain = target.boardDomain ?? target.projectId + ".firebaseapp.com";
    if (installed.project_id !== target.projectId || site.projectId !== target.projectId ||
        site.authDomain !== domain || !site.appId.startsWith("1:" + site.messagingSenderId + ":web:") ||
        !installed.client_id.startsWith(site.messagingSenderId + "-")) throw new Error();
    return {
      app: { projectId: site.projectId, apiKey: site.apiKey, appId: site.appId },
      clientId: installed.client_id, clientSecret: installed.client_secret,
    };
  } catch {
    throw new Error("Windows 用 OAuth と Firebase 接続設定の種類・対象・保存先を確認してください。");
  }
}

export async function exchangeCode(body: URLSearchParams, secret: string, signal: AbortSignal, send = fetch) {
  const form = new URLSearchParams(body);
  form.set("client_secret", secret);
  const response = await send(endpoint, {
    method: "POST", body: form, redirect: "error",
    signal: AbortSignal.any([signal, AbortSignal.timeout(20000)]),
  });
  if (!response.ok) throw new Error("Google のコード交換に失敗しました。");
  const result = z.object({ id_token: z.string().min(1) }).safeParse(await response.json());
  if (!result.success) throw new Error("Google の ID トークンを取得できません。");
  return result.data.id_token;
}
