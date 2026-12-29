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

export function call(token: string, path: string, data?: unknown) {
  const sender = path === "sync";
  return fetch(api + (sender ? "ingest" : "owner") + "/v1/" + path, {
    method: data ? "POST" : "GET", body: data ? JSON.stringify(data) : null,
    headers: { ...(sender ? {} : { origin }), Authorization: "Bearer " + token, "Content-Type": "application/json" },
  });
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
