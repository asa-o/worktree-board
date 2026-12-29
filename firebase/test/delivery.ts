import test from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { database, hash, iso } from "../functions/src/core.ts";
import { deliver } from "../functions/src/delivery.ts";
import { retries } from "../functions/src/delivery.ts";
import { subscriptions, targets, type Subscription } from "../functions/src/subscriptions.ts";
import { allowed, defaults, payload } from "../../src/cloud-contract/push.ts";
import { recorder } from "../functions/src/transport.ts";
import { checkHosts } from "./demo.ts";
import { login, call } from "./client.ts";
import { setTimeout } from "node:timers/promises";
import { example } from "./identity.ts";

test("C11・C12 通知の処理権・再送・期限・失効・端末設定", async () => {
  checkHosts();
  const db = database();
  let now = Date.now();
  const clock = () => now;
  const newFid = () => "c" + randomBytes(16).toString("base64url").slice(0, 21);
  const id = randomUUID(), second = randomUUID();
  const change = (data: object) => subscriptions(db, "POST", data, now, false);
  const fid = newFid();
  await change({ id, action: "enable", name: "架空端末", fid });
  await assert.rejects(change({ id: second, action: "enable", name: "別端末", fid }));
  await change({ id: second, action: "enable", name: "別端末", fid: newFid() });
  await change({ id: second, action: "settings", name: "別端末", settings: { ...defaults, kinds: [] } });
  const ref = db.collection("subscriptions").doc(id);
  const read = async () => (await ref.get()).data() as Subscription;
  const sub = await read();
  const all = [sub, (await db.collection("subscriptions").doc(second).get()).data() as Subscription];
  const screen = await subscriptions(db, "GET", undefined, now, false);
  assert.ok(!JSON.stringify(screen).includes(fid));
  assert.deepEqual(Object.keys(targets(all, "done", null, null, now, false).delivery), [id]);
  assert.equal(Object.keys(targets(all, "done", null, null, now, true).delivery).length, 0);
  const quiet = { ...defaults, quiet: { start: "22:30", end: "07:00", zone: "Asia/Tokyo" } };
  for (const [time, ok] of [["13:30", false], ["19:00", false], ["22:00", true]] as const) {
    assert.equal(allowed(quiet, "done", null, null, Date.parse("2026-01-01T" + time + ":00Z")), ok);
  }
  const create = async () => {
    const doc = db.collection("notices").doc(hash(randomUUID()));
    await doc.set({ kind: "test", signal: null, deviceId: null, slotId: null, readAt: null, createdAt: iso(now),
      occurredAt: iso(now), expiresAt: iso(now + 86400000), historyOnly: false,
      ...targets([await read()], "test", null, null, now, false), nextAttemptAt: null });
    return doc;
  };
  const sent: string[] = [];
  const send = recorder(value => sent.push(value));
  const notice = await create();
  const attempt = (doc: typeof notice) => deliver(db, doc.id, send, clock, () => true);
  await Promise.all([attempt(notice), attempt(notice)]);
  assert.deepEqual(sent, [notice.id]);
  const interrupted = await create();
  await interrupted.update({ ["delivery." + id + ".next"]: iso(now + 60000), ["delivery." + id + ".lease"]: "old" });
  await attempt(interrupted);
  assert.equal(sent.length, 1);
  now += 60000;
  await attempt(interrupted);
  assert.equal(sent.length, 2);
  const retry = await create();
  await deliver(db, retry.id, async message => {
    assert.deepEqual(payload.parse(message.data), { v: "1", id: retry.id });
    assert.ok(!("notification" in message));
    assert.ok(Number(message.webpush?.headers?.TTL) <= 600);
    throw { status: 429, retryAfter: 125 };
  }, clock, () => true);
  assert.equal((await retry.get()).get("delivery")[id].next, iso(now + 125000));
  now += 125000;
  await attempt(retry);
  assert.ok(sent.includes(retry.id));
  // 送信待ちの間に成功の報告が届いたら、失敗の履歴だけを残す。
  const resolved = await create();
  const deviceId = randomUUID(), slotId = randomUUID(), groupId = randomUUID();
  const pc = db.collection("devices").doc(deviceId), snapshot = db.collection("snapshots").doc(slotId);
  const row = example.rows[0];
  await pc.set({ active: true, slots: { [slotId]: { groupId, health: "ok", version: 9, skew: false } } });
  await snapshot.set({ deviceId, version: 9, rows: [{ ...row, task: { ...row.task, verification: "passed", revision: 4 } }] });
  await resolved.update({ kind: "verification_failed", deviceId, slotId,
    signal: { ...example.signals[0], occurredAt: iso(now), kind: "verification_failed", verification: "failed" } });
  await attempt(resolved);
  assert.equal((await resolved.get()).get("delivery")[id].status, "skipped");
  assert.ok(!sent.includes(resolved.id));
  await Promise.all([pc.delete(), snapshot.delete(), resolved.delete()]);
  const paused = await create();
  await deliver(db, paused.id, send, clock, () => false);
  await attempt(paused);
  assert.equal((await paused.get()).get("delivery")[id].status, "skipped");
  assert.ok(!sent.includes(paused.id));
  const expired = await create();
  now += 600000;
  await attempt(expired);
  assert.equal((await expired.get()).get("delivery")[id].status, "expired");
  const old = await create();
  await deliver(db, old.id, async () => {
    await change({ id, action: "refresh", fid: newFid(), generation: 1 });
    throw { code: "messaging/installation-id-not-registered" };
  }, clock, () => true);
  assert.ok((await read()).active);
  assert.equal((await read()).generation, 2);
  const bad = await create();
  await deliver(db, bad.id, async () => { throw { code: "messaging/installation-id-not-registered" }; }, clock, () => true);
  assert.equal((await read()).active, false);
  await change({ id: second, action: "disable" });
  await assert.rejects(change({ id: second, action: "refresh", fid: newFid(), generation: 1 }));
});

test("C11 テスト配信は通知作成トリガー経由で代替送信の受理を待つ", async () => {
  checkHosts();
  const token = await login(), id = randomUUID();
  const fid = "d" + randomBytes(16).toString("base64url").slice(0, 21);
  const sub = { action: "enable", id, fid, name: "試験端末" };
  assert.equal((await call(token, "subscriptions", sub)).status, 200);
  assert.equal((await call(token, "subscriptions/test", { id })).status, 200);
  const db = database();
  const notices = await db.collection("notices").where("kind", "==", "test").get();
  const doc = notices.docs.find(d => d.get("delivery")[id])!;
  let result = "pending";
  for (let i = 0; i < 60; ++i) {
    result = (await doc.ref.get()).get("delivery")[id].status;
    if (result === "accepted") break;
    await setTimeout(250);
  }
  assert.equal(result, "accepted");
  await doc.ref.update({ ["delivery." + id + ".next"]: iso(Date.now() - 1000),
    ["delivery." + id + ".status"]: "leased", nextAttemptAt: iso(Date.now() - 1000) });
  await retries(db, Date.now(), Date.now() + 30000);
  for (let i = 0; i < 60; i++) {
    if ((await doc.ref.get()).get("delivery")[id].count === 2) break;
    await setTimeout(250);
  }
  assert.equal((await doc.ref.get()).get("delivery")[id].count, 2);
  assert.equal((await call(token, "subscriptions", { id, action: "disable" })).status, 200);
  assert.equal((await call(token, "subscriptions/test", { id })).status, 409);
});
