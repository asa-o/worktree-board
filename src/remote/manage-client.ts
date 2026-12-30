import { fetchOwner, auth, ApiError } from "./client.ts";

let session: { uid: string; token: string; expires: number } | undefined;
export function clear() { session = undefined; }
export async function exchange(code: string) {
  const uid = auth.currentUser?.uid;
  if (!uid) throw new ApiError(401);
  const result = await fetchOwner("v2/session", { code }) as { token: string; expires: number };
  if (uid !== auth.currentUser?.uid) throw new ApiError(401);
  session = { uid, ...result };
  return session.expires;
}
export function request(path: string, body?: object) {
  // 移行後の日常操作は通常のログインだけで利用できる。許可は API が判定する。
  if (["subscriptions", "subscriptions/test", "notices/read"].includes(path) && !session) return fetchOwner(path, body);
  if (!session || auth.currentUser?.uid !== session.uid || Date.now() >= session.expires) return Promise.reject(new ApiError(428));
  return fetchOwner(path, body, { "X-Board-Session": session.token });
}
