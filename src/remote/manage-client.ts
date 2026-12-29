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
  if (!session || auth.currentUser?.uid !== session.uid || Date.now() >= session.expires) return Promise.reject(new ApiError(428));
  return fetchOwner(path, body, { "X-Board-Session": session.token });
}
