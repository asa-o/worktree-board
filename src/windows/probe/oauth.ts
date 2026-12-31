import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { once } from "node:events";

// UI に戻してよい失敗だけを限定し、SDK やブラウザのエラー本文と区別する。
export class LoginFailure extends Error {
  constructor(reason: "cancelled" | "timeout" | "browser") {
    super({
      cancelled: "ログインを中止しました。",
      timeout: "ログインの期限が切れました。前の画面を閉じてもう一度試してください。",
      browser: "ブラウザを起動できません。",
    }[reason]);
  }
}

// 戻り先は実行ごとのループバックに固定。エミュレーターではブラウザと交換処理を差し替える。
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
    if (!url || !req.url?.startsWith("/?") || url.origin !== redirect.origin || url.pathname !== redirect.pathname) {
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
    // 戻り先のクエリをアドレス欄から取り除く。外部リソースの読み込みは許可しない。
    const nonce = randomBytes(16).toString("base64");
    res.setHeader("Content-Type", "text/html; charset=utf-8");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy", "default-src 'none'; frame-ancestors 'none'; script-src 'nonce-" + nonce + "'");
    res.end('<!doctype html><html lang="ja"><title>Worktree Board</title><script nonce="' + nonce +
      '">history.replaceState(null,"","/")</script><h1>Worktree Board</h1><p>' +
      (cancelled ? "ログインを中止しました。" : "Google からの応答を受け取りました。") +
      "このタブを閉じてアプリに戻ってください。</p></html>");
    if (cancelled) result.reject(new LoginFailure("cancelled"));
    else result.resolve(code!);
  });
  let used = false;
  let redirect: URL;
  try {
    server.listen(0, "127.0.0.1");
    await once(server, "listening", { signal });
    const address = server.address();
    if (!address || typeof address === "string") throw new Error("一時ポートを開けません。");
    redirect = new URL("http://127.0.0.1:" + address.port + "/");
    const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
    url.search = new URLSearchParams({
      client_id: clientId, redirect_uri: redirect.href, response_type: "code", scope: "openid email",
      state, prompt: "select_account", code_challenge_method: "S256",
      code_challenge: createHash("sha256").update(verifier).digest("base64url"),
    }).toString();
    const abort = () => result.reject(new LoginFailure("timeout"));
    signal.addEventListener("abort", abort, { once: true });
    try {
      void open(url).catch(() => result.reject(new LoginFailure("browser")));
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
