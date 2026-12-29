import assert from "node:assert/strict";
import test from "node:test";
import { call, fixture, login } from "./client.ts";
import { checkOwner } from "../functions/src/http.ts";
import { uid } from "./demo.ts";
import { getAuth } from "../functions/node_modules/firebase-admin/lib/auth/index.js";
import { database } from "../functions/src/core.ts";
import { readFileSync } from "node:fs";

export const example = JSON.parse(readFileSync(new URL("../../docs/firebase-sync.md", import.meta.url), "utf8").split("```json")[1]!.split("```")[0]!);

test("C2・C3 所有者と PC、登録と送信の権限を分離", async () => {
  const token = await login(), other = await login("another-user");
  assert.equal((await call(other, "summary")).status, 403);
  const mock = { uid, auth_time: 1, firebase: { sign_in_provider: "google.com" } } as Parameters<typeof checkOwner>[1];
  assert.throws(() => checkOwner("", mock, false, 1000));
  assert.throws(() => checkOwner(uid, mock, true, 301001));
  checkOwner(uid, mock, true, 301000);
  const group = await call(token, "groups", { name: "旅の手帳" });
  assert.equal(group.status, 200);
  const { groupId } = await group.json();
  const a = fixture(groupId), b = fixture(groupId);
  for (const pc of [a, b]) {
    assert.equal((await call(token, "devices", pc.body)).status, 200);
    assert.equal((await call(token, "devices", pc.body)).status, 409);
  }
  const res = await call(token, "summary");
  assert.equal(res.status, 200);
  const body = await res.text();
  assert.ok(body.includes(a.slotId) && !body.includes(a.digest));
  const packet = { ...example, ...a.base };
  assert.equal((await call(a.secret, "summary")).status, 401);
  assert.equal((await call(a.digest, "sync", packet)).status, 401);
  assert.equal((await call(b.secret, "sync", packet)).status, 401);
  assert.equal((await call(a.secret, "sync", { ...packet, slotId: b.slotId })).status, 403);
  assert.equal((await call(a.secret, "sync", { ...packet, rows: [{ ...example.rows[0], text: { next: "対象外" } }] })).status, 403);
  for (const pc of [a, b]) {
    assert.equal((await call(token, "revoke", { deviceId: pc.deviceId })).status, 200);
    assert.equal((await call(pc.secret, "sync", { ...packet, ...pc.base })).status, 401);
  }
  database();
  await getAuth().revokeRefreshTokens(uid);
  assert.equal((await call(token, "summary")).status, 401);
});
