import { issue } from "../functions/src/management.ts";
import { database } from "../functions/src/core.ts";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import assert from "node:assert/strict";
import { demo } from "../../src/cloud-contract/environment.ts";
import { api, auth, checkHosts, origin, uid } from "./demo.ts";

export async function login(localId = uid) {
  checkHosts();
  const providerId = "google.com", email = localId + "@example.invalid";
  const created = await fetch(auth + "/identitytoolkit.googleapis.com/v1/projects/" + demo + "/accounts:batchCreate", {
    method: "POST", headers: { Authorization: "Bearer owner", "Content-Type": "application/json" },
    body: JSON.stringify({ users: [{ localId, email, emailVerified: true, providerUserInfo: [{ providerId, rawId: localId, email }] }] }),
  });
  assert.equal(created.status, 200);
  const res = await fetch(auth + "/identitytoolkit.googleapis.com/v1/accounts:signInWithIdp?key=demo-only", {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ requestUri: origin, returnSecureToken: true,
      postBody: new URLSearchParams({ providerId, id_token: JSON.stringify({ sub: localId, email, email_verified: true }) }).toString() }),
  });
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.ok(data.localId === localId && data.idToken);
  return data.idToken as string;
}

export function code() {
  checkHosts();
  return issue(database(), uid, Date.now());
}

export function rawCall(token: string, path: string, data?: unknown, session?: string) {
  checkHosts();
  const sender = path === "sync" || !!data && /^v2\/(scope|project|connect|prove|pair|sync|events|pages|poll|roots|first)$/.test(path);
  return fetch(api + (sender ? "ingest/" : "owner/") + (path.startsWith("v2/") ? path : "v1/" + path), {
    method: data ? "POST" : "GET", body: data ? JSON.stringify(data) : null,
    headers: { ...(sender ? {} : { origin }), ...(session && { "X-Board-Session": session }),
      Authorization: "Bearer " + token, "Content-Type": "application/json" },
  });
}

// 旧試験の管理操作にも本物の引換と検査を通す。閲覧試験は rawCall を直接使用する。
export async function call(token: string, path: string, data?: unknown) {
  if (!/^(v2\/)?(subscriptions|notices\/read|groups|devices|slots|revoke)/.test(path)) return rawCall(token, path, data);
  const res = await rawCall(token, "v2/session", { code: await code() });
  assert.equal(res.status, 200);
  return rawCall(token, path, data, (await res.json()).token);
}

export function fixture(groupId: string) {
  const secret = randomBytes(32).toString("base64url");
  const deviceId = randomUUID(), slotId = randomUUID();
  const digest = createHash("sha256").update(secret).digest("hex");
  const body = { name: "架空端末", groups: { [slotId]: groupId },
    registration: { deviceId, v: 1, digest, slots: [{ slotId, fields: [] as string[] }] } };
  const base = { v: 1, seq: 1, deviceId, slotId, capturedAt: new Date().toISOString() };
  return { body, base, secret, digest, deviceId, slotId };
}
