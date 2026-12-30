import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

// W0 ではブラウザとトークン交換を試験用の関数に置き換える。戻り先は外から指定させない。
export async function desktopLogin(
  clientId: string,
  open: (authorization: URL) => Promise<void>,
  exchange: (body: URLSearchParams, signal: AbortSignal) => Promise<string>,
  signal: AbortSignal,
) {
  signal.throwIfAborted();
  const verifier = randomBytes(48).toString("base64url");
  const state = randomBytes(32).toString("base64url");
  const result = Promise.withResolvers<string>();
  const server = createServer({ maxHeaderSize: 8192, requestTimeout: 5000 }, (req, res) => {
    res.setHeader("Cache-Control", "no-store");
    res.setHeader("Content-Type", "text/plain; charset=utf-8");
    res.setHeader("Connection", "close");
    const url = URL.parse(req.url ?? "/", redirect);
    if (!url || !req.url?.startsWith("/callback?") || url.origin !== redirect.origin || url.pathname !== redirect.pathname) {
      res.writeHead(400).end("ログインの戻り先を確認してください。");
      return;
    }
    const params = url.searchParams;
    const code = params.get("code");
    const cancelled = params.has("error");
    if (used || req.method !== "GET" || req.headers.host !== redirect.host ||
        params.getAll("state").length !== 1 || params.get("state") !== state ||
        (cancelled ? params.has("code") : !code || params.getAll("code").length !== 1)) {
      res.writeHead(400).end("ログインの戻り先を確認してください。");
      return;
    }
    used = true;
    res.end("このタブを閉じてアプリに戻ってください。");
    if (cancelled) result.reject(new Error("ログインを中止しました。"));
    else result.resolve(code!);
  });
  let used = false;
  let redirect: URL;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("一時ポートを開けません。");
    redirect = new URL("http://127.0.0.1:" + address.port + "/callback");
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirect.href, response_type: "code", scope: "openid email",
      state, prompt: "select_account", code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    const abort = () => result.reject(new Error("ログインの期限が切れました。"));
    signal.addEventListener("abort", abort, { once: true });
    try {
      void open(url).catch(() => result.reject(new Error("ブラウザを起動できません。")));
      const code = await result.promise;
      server.close();
      return await exchange(new URLSearchParams({
        code, client_id: clientId, code_verifier: verifier, grant_type: "authorization_code", redirect_uri: redirect.href,
      }), signal);
    } finally { signal.removeEventListener("abort", abort); }
  } finally {
    if (server.listening) server.close();
    server.closeAllConnections();
  }
}
