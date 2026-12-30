import { endAccess, removePermit } from "./permit.ts";
import { disconnect } from "./notification-client.ts";
import { initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, GoogleAuthProvider, reauthenticateWithPopup, signInWithPopup, signOut } from "firebase/auth";
import { demo, endpoint, target, web } from "../cloud-contract/environment.ts";
import { allowedOrigin } from "./origin.ts";

if (!allowedOrigin) throw new Error("接続先が異なります");
const config = await (await fetch("/board-config.json", { cache: "no-store", redirect: "error" })).json();
const { region, ...input } = config;
export const settings = web.parse(input);
const address = target.parse({ region, projectId: settings.projectId });
export const testing = settings.projectId === demo;
if (testing ? location.hostname !== "127.0.0.1" : "https://" + settings.authDomain !== location.origin) {
  throw new Error("接続先が異なります");
}
const base = testing ? "http://127.0.0.1:15001/" + demo + "/" + region + "/owner/v1/" : endpoint(address, "owner");
export const app = initializeApp(settings);
export const auth = getAuth(app);
if (testing) connectAuthEmulator(auth, "http://127.0.0.1:19099", { disableWarnings: true });
export const login = () => signInWithPopup(auth, new GoogleAuthProvider().setCustomParameters({ prompt: "select_account" }));
export const renew = () => reauthenticateWithPopup(auth.currentUser!, new GoogleAuthProvider());
export async function recent() {
  const user = auth.currentUser;
  if (!user) throw new Error();
  const age = Date.now() - Date.parse((await user.getIdTokenResult()).authTime);
  if (!(age >= -5000 && age < 270000)) await renew();
  if (auth.currentUser !== user) throw new Error();
}
export async function logout() {
  const uid = auth.currentUser?.uid;
  if (uid) endAccess(uid);
  const forget = uid ? removePermit(uid).catch(() => {}) : undefined;
  const cleanup = disconnect().catch(() => {});
  // ブラウザの購読解除が応答しない場合もログアウトを妨げない。
  await Promise.all([signOut(auth), forget, Promise.race([cleanup, new Promise(done => setTimeout(done, 3000))])]);
}

export class ApiError extends Error {
  code: number;
  retry: number;
  constructor(code: number, retry = 15000) {
    super(code === 428 ? "本人確認の有効期限が切れました。もう一度確認してください。" :
      code === 401 || code === 403 ? "閲覧できません。許可された Google アカウントでログインしてください。" :
      code === 409 ? "登録済みか上限に達しています。" : code === 400 ? "入力項目を確認してください。" : "通信できません。");
    this.code = code; this.retry = retry;
  }
}
export function request(path: string, body?: object, signal?: AbortSignal) {
  if (body && path !== "v2/queries") throw new ApiError(403);
  return fetchOwner(path, body, {}, signal);
}
export async function fetchOwner(path: string, body?: object, headers: Record<string, string> = {}, signal?: AbortSignal) {
  const user = auth.currentUser;
  if (!user) throw new ApiError(401);
  const token = await user.getIdToken();
  const res = await fetch((path.startsWith("v2/") ? base.slice(0, -3) : base) + path, { method: body ? "POST" : "GET", redirect: "error", cache: "no-store",
    headers: { ...headers, "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: body ? JSON.stringify(body) : null, signal: AbortSignal.any([AbortSignal.timeout(12000), ...(signal ? [signal] : [])]) });
  if (auth.currentUser !== user) throw new ApiError(401);
  if ((res.status === 401 || res.status === 403) && /^(?:access|(?:v2\/)?(?:summary|snapshots)(?:\?|$))/.test(path)) endAccess(user.uid);
  if (!res.ok) throw new ApiError(res.status, (Number(res.headers.get("Retry-After")) || 15) * 1000);
  return res.json() as Promise<unknown>;
}
