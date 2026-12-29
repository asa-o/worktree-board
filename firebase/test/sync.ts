import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import { call, fixture, login } from "./client.ts";
import { example } from "./identity.ts";
import { database } from "../functions/src/core.ts";
import { cleanup } from "../functions/src/maintenance.ts";

test("C4〜C7 同じグループの2台、通番逆転・重複・部分更新と削除の再開", async () => {
  const token = await login();
  const { groupId } = await (await call(token, "groups", { name: "同じグループ" })).json();
  const a = fixture(groupId), b = fixture(groupId);
  const row = { ...example.rows[0], text: { branch: "feature/map" } };
  for (const pc of [a, b]) {
    pc.body.registration.slots[0]!.fields.push("branch");
    assert.equal((await call(token, "devices", pc.body)).status, 200);
    const git = { ...row.git, headCheck: pc === a ? "changed" : "same", changes: { ...row.git.changes, staged: pc === a ? 1 : 2 } };
    assert.equal((await call(pc.secret, "sync", { ...example, ...pc.base, rows: [{ ...row, git }] })).status, 200);
  }
  const snapshots = async () => (await call(token, "snapshots?slots=" + [a.slotId, b.slotId].join(","))).json();
  const both = await snapshots();
  assert.equal(both.length, 2);
  assert.equal(both[0].rows[0].git.headCheck, "changed");
  assert.equal(both[1].rows[0].git.changes.staged, 2);
  const current = { ...example, ...a.base, seq: 42, rows: [row],
    signals: [{ ...example.signals[0], occurredAt: a.base.capturedAt }] };
  const send = (changes = {}) => call(a.secret, "sync", { ...current, ...changes });
  const ack = await (await send()).json();
  assert.deepEqual(await (await send()).json(), { ...ack, duplicate: true });
  assert.equal((await send({ rows: [] })).status, 409);
  assert.equal((await send({ seq: 41 })).status, 409);
  assert.equal((await send({ seq: 44, quality: "partial", rows: [] })).status, 200);
  assert.equal((await snapshots())[0].version, 42);
  const placeId = randomUUID();
  assert.equal((await send({ seq: 45, rows: [{ ...row, placeId, task: null }] })).status, 200);
  assert.equal((await snapshots())[0].rows[0].placeId, placeId);
  assert.equal((await send({ seq: 46, rows: [] })).status, 200);
  assert.equal((await snapshots())[0].rows.length, 0);
  const db = database();
  const notices = db.collection("notices").where("slotId", "==", a.slotId);
  assert.equal((await notices.get()).size, 1);
  const retire = { ...a.base, kind: "retire", seq: 47 };
  assert.equal((await call(a.secret, "sync", retire)).status, 200);
  assert.ok((await (await call(a.secret, "sync", retire)).json()).duplicate);
  assert.equal((await send({ seq: 48 })).status, 403);
  assert.equal((await snapshots()).length, 1);
  await cleanup(db, Date.now(), Date.now() + 5000);
  assert.equal((await notices.get()).size, 0);
  await cleanup(db, Date.now(), Date.now() + 5000);
  assert.equal((await snapshots())[0].deviceId, b.deviceId);
  await cleanup(db, Date.now() + 31 * 86400000, Date.now() + 5000);
  assert.equal((await snapshots()).length, 0);
  for (const pc of [a, b]) await call(token, "revoke", { deviceId: pc.deviceId });
});
