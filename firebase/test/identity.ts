import { cleanup } from "../functions/src/maintenance.ts";
import { randomUUID } from "node:crypto";
import { code, rawCall } from "./client.ts";
import { issue, exchange, manage } from "../functions/src/management.ts";
import { database } from "../functions/src/core.ts";
import assert from "node:assert/strict";
import test from "node:test";
import { call, fixture, login } from "./client.ts";
import { checkOwner } from "../functions/src/http.ts";
import { uid } from "./demo.ts";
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
});

test("C20・C21 閲覧だけの本人、管理コードの期限と再利用、v2 の両側照合", async () => {
  const token = await login();
  for (const path of ["groups", "devices", "slots", "revoke", "notices/read", "subscriptions", "subscriptions/test"]) {
    for (const v of ["", "v2/"]) assert.equal((await rawCall(token, v + path, {})).status, 428);
  }
  const ticket = await code();
  assert.equal((await rawCall(token, "v2/session", { code: ticket })).status, 200);
  assert.equal((await rawCall(token, "v2/session", { code: ticket })).status, 403);
  const db = database();
  const old = await issue(db, uid, 0);
  await assert.rejects(exchange(db, uid, 300, { code: old }, 300000));
  const key = await issue(db, uid, 0);
  for (let i = 0; i < 5; i++) await assert.rejects(exchange(db, uid, 0, { code: "a".repeat(43) }, 1));
  await assert.rejects(exchange(db, uid, 0, { code: key }, 2));
  const granted = await exchange(db, uid, 0, { code: await issue(db, uid, 0) }, 1);
  await manage(db, uid, 0, granted.token, 299999);
  await assert.rejects(manage(db, uid, 0, granted.token, 300000));
  const pc = fixture((await (await call(token, "groups", { name: "旅程" })).json()).groupId);
  const slot = { slotId: pc.slotId, fields: [], options: ["detail"], rows: 3, omitted: 0 };
  const body = { ...pc.body, registration: { ...pc.body.registration, v: 2, slots: [slot] } };
  assert.equal((await call(token, "devices", body)).status, 400);
  assert.equal((await call(token, "v2/devices", body)).status, 200);
  assert.equal((await call(pc.secret, "v2/pair", { deviceId: pc.deviceId, slot })).status, 200);
  assert.equal((await call(pc.secret, "v2/pair", { deviceId: pc.deviceId, slot: { ...slot, options: ["timeline"] } })).status, 403);
  assert.equal((await call(pc.secret, "v2/pair", { deviceId: pc.deviceId, slot: { ...slot, unknown: true } })).status, 400);
  assert.equal((await call(token, "revoke", { deviceId: pc.deviceId })).status, 200);
});

test("C22・C23 現在値と時系列を別に照合し、通知とは独立して順不同・重複を扱う", async () => {
  const token = await login();
  const pc = fixture((await (await call(token, "groups", { name: "旅の手帳" })).json()).groupId);
  const { slotId, deviceId } = pc;
  const slot = { slotId, fields: [], options: ["detail", "timeline"], rows: 1, omitted: 0 };
  const body = { ...pc.body, registration: { ...pc.body.registration, v: 2, slots: [slot] } };
  assert.equal((await call(token, "v2/devices", body)).status, 200);
  const r = example.rows[0];
  const ext = { placeId: r.placeId, last: r.observedAt, basis: "git", detached: false, activity: [],
    wait: null, ahead: 1, behind: 0, tracking: "same" };
  const p = { ...example, ...pc.base, v: 2, details: [ext], signals: [] };
  assert.equal((await call(pc.secret, "v2/sync", p)).status, 200);
  const key = "snapshots?slots=" + slotId;
  assert.equal((await (await call(token, key)).json())[0].details, undefined);
  assert.deepEqual((await (await call(token, "v2/" + key)).json())[0].details, [ext]);
  const items = Array.from({ length: 21 }, (_, i) => ({ id: randomUUID(), placeId: r.placeId, at: p.capturedAt,
    order: i + 1, kind: i === 1 ? "handoff" : "report", task: { ...r.task, verification: i ? "passed" : "failed", revision: i + 1 } }));
  const send = (items: unknown[]) => call(pc.secret, "v2/events", { v: 2, deviceId, slotId, items });
  for (const batch of [items.slice(1), items.slice(0, 1), items.slice(1)]) assert.equal((await send(batch)).status, 200);
  assert.equal((await send([{ ...items[0], text: { title: "許可なし" } }])).status, 403);
  const query = "v2/timeline?slotId=" + slotId + "&placeId=" + r.placeId;
  const latest = await (await call(token, query)).json();
  assert.equal(latest.items.length, 20);
  assert.equal(latest.items[0].order, 21);
  assert.equal((await (await call(token, query + "&cursor=" + latest.next)).json()).items.length, 1);
  assert.equal((await (await call(token, "summary")).json()).unread, 0);
  assert.equal((await call(pc.secret, "v2/sync", { ...p, seq: 2, details: null })).status, 200);
  assert.equal((await (await call(token, "v2/" + key)).json())[0].details, null);
  await call(token, "revoke", { deviceId });
  assert.equal((await call(token, query)).status, 403);
  for (let i = 0; i < 2; i++) await cleanup(database(), Date.now(), Date.now() + 5000);
  assert.equal((await database().collection("progressEvents").where("slotId", "==", slotId).get()).size, 0);
});
