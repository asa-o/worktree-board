import { initializeApp } from "firebase/app";
import { connectAuthEmulator, getAuth, GoogleAuthProvider, reauthenticateWithPopup, signInWithPopup, signOut } from "firebase/auth";
import { demo, endpoint, target, web } from "../cloud-contract/environment.ts";

const config = await (await fetch("/board-config.json", { cache: "no-store" })).json();
const { region, ...input } = config;
export const settings = web.parse(input);
const address = target.parse({ region, projectId: settings.projectId });
export const testing = settings.projectId === demo;
if (testing && location.hostname !== "127.0.0.1") throw new Error("試験先が異なります");
const base = testing ? "http://127.0.0.1:15001/" + demo + "/" + region + "/owner/v1/" : endpoint(address, "owner");
export const app = initializeApp(settings);
export const auth = getAuth(app);
if (testing) connectAuthEmulator(auth, "http://127.0.0.1:19099", { disableWarnings: true });
export const login = () => signInWithPopup(auth, new GoogleAuthProvider());
export const renew = () => reauthenticateWithPopup(auth.currentUser!, new GoogleAuthProvider());
export const logout = () => signOut(auth);

export class ApiError extends Error {
  code: number;
  constructor(code: number) {
    super(code === 428 ? "本人確認を更新して、もう一度操作してください。" :
      code === 401 || code === 403 ? "閲覧できません。本人のアカウントでログインしてください。" :
      code === 409 ? "登録済みか上限に達しています。" : code === 400 ? "入力項目を確認してください。" : "通信できません。");
    this.code = code;
  }
}
export async function request(path: string, body?: object) {
  const user = auth.currentUser;
  if (!user) throw new ApiError(401);
  const token = await user.getIdToken();
  const res = await fetch(base + path, { method: body ? "POST" : "GET", redirect: "error", cache: "no-store",
    headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
    body: body ? JSON.stringify(body) : null, signal: AbortSignal.timeout(12000) });
  if (auth.currentUser !== user) throw new ApiError(401);
  if (!res.ok) throw new ApiError(res.status);
  return res.json() as Promise<unknown>;
}
