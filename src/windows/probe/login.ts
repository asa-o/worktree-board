import { spawn } from "node:child_process";
import { basename, isAbsolute, join } from "node:path";
import { once } from "node:events";
import { initializeApp, deleteApp, setLogLevel } from "firebase/app";
import { GoogleAuthProvider, initializeAuth, inMemoryPersistence, reauthenticateWithCredential,
  signInWithCredential, signOut } from "firebase/auth";
import { loginConfig, exchangeCode } from "./google.ts";
import { desktopLogin, LoginFailure } from "./oauth.ts";

async function open(authorization: URL) {
  const zen = process.env.BOARD_ZEN_EXE;
  if (zen && (!isAbsolute(zen) || basename(zen).toLowerCase() !== "zen.exe")) throw new Error();
  const exe = zen ?? join(process.env.SystemRoot!, "System32", "rundll32.exe");
  const args = zen ? ["-new-window", authorization.href] : ["url.dll,FileProtocolHandler", authorization.href];
  const child = spawn(exe, args, { windowsHide: true, detached: true, stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
}

let stage = "設定の照合";
async function run() {
  setLogLevel("silent");
  const config = loginConfig(process.env.LOCALAPPDATA!);
  console.log("Windows 用 OAuth と Firebase の設定が一致しました。");
  if (process.argv[2] !== "--login") return;
  const app = initializeApp(config.app);
  const auth = initializeAuth(app, { persistence: inMemoryPersistence });
  async function credential() {
    stage = "ブラウザでの本人確認";
    const id = await desktopLogin(config.clientId, open, async (body, signal) => {
      stage = "Google の認証コード交換";
      return exchangeCode(body, config.clientSecret, signal);
    }, AbortSignal.timeout(300000));
    return GoogleAuthProvider.credential(id);
  }
  try {
    console.log("1/2　Web 版で使用中の Google アカウントを選んでください。");
    const login = await credential();
    stage = "Firebase へのログイン";
    const { user } = await signInWithCredential(auth, login);
    if (!user.emailVerified || user.isAnonymous) throw new Error();
    console.log("Google 資格で Firebase にログインしました。");
    stage = "Firebase のトークン更新";
    const current = await user.getIdTokenResult(true);
    if (current.signInProvider !== "google.com" || current.claims.aud !== config.app.projectId ||
        current.claims.sub !== user.uid) throw new Error();
    console.log("更新後の発行対象と利用者が一致しました。");
    console.log("2/2　再認証のため、もう一度同じアカウントを選んでください。");
    const fresh = await credential();
    stage = "Firebase の再認証";
    const next = await reauthenticateWithCredential(user, fresh);
    if (next.user.uid !== user.uid) throw new Error();
    console.log("同一利用者の再認証に成功しました。");
    stage = "ログアウト";
    await signOut(auth);
    if (auth.currentUser !== null) throw new Error();
    console.log("試験用の閲覧セッションを終了しました。");
  } finally {
    await deleteApp(app);
  }
}

// SDK の生のエラーにはトークン、アドレスやリクエストが含まれ得る。固定した説明だけを返す。
run().catch(error => {
  const messages = new Map([
    ["auth/invalid-credential", "Google の資格と Firebase 側の受け入れ設定を確認してください。"],
    ["auth/user-mismatch", "選択したアカウントが一致しません。"],
    ["auth/operation-not-allowed", "Google プロバイダの設定を確認してください。"],
    ["auth/network-request-failed", "ネットワーク接続を確認してください。"],
    ["auth/app-not-authorized", "API キーのアプリ制限を確認してください。"],
    ["auth/invalid-api-key", "Firebase の API キー設定を確認してください。"],
    ["auth/user-disabled", "この利用者は無効です。"],
  ]);
  console.log(error instanceof LoginFailure ? error.message :
    stage + "を完了できませんでした。" + (messages.get(error?.code) ?? ""));
  process.exitCode = 1;
});
