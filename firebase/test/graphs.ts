import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test } from "node:test";
import { call, fixture, login } from "./client.ts";
import { example } from "./identity.ts";
import { database } from "../functions/src/core.ts";
import { cleanup } from "../functions/src/maintenance.ts";
import { checkRequest, readPage } from "../functions/src/graphs.ts";

test("C24〜C26・C30 両起点、同時要求・期限・制限、版の変化、解除と応答の競合", async () => {
  const token = await login();
  const pc = fixture((await (await call(token, "groups", { name: "旅の手帳" })).json()).groupId);
  const { deviceId, slotId, secret } = pc;
  const slot = { slotId, fields: [], options: ["projectGraph", "worktreeGraph"], rows: 5, omitted: 0 };
  assert.equal((await call(token, "v2/devices", { ...pc.body, registration:
    { ...pc.body.registration, v: 2, slots: [slot] } })).status, 200);
  const rows = Array.from({ length: 5 }, () => ({ ...example.rows[0], placeId: randomUUID() }));
  assert.equal((await call(secret, "v2/sync", { ...example, ...pc.base, v: 2, rows, signals: [], details: null })).status, 200);
  const root = { slotId, deviceId, project: randomUUID(), places: Object.fromEntries(rows.map(r => [r.placeId, randomUUID()])) };
  const q = { kind: "projectGraph", slotId };
  const work = (i: number) => ({ kind: "worktreeGraph", slotId, placeId: rows[i].placeId });
  const request = (data: object) => call(token, "v2/queries", data);
  for (let i = 0; i < 2; i++) assert.equal((await (await call(secret, "v2/roots", root)).json()).prefetch, true);
  assert.equal((await request({ ...q, offset: 10 })).status, 400);
  assert.equal((await request({ ...q, path: "任意" })).status, 400);
  assert.equal((await request({ ...work(1), placeId: randomUUID() })).status, 403);
  const [a, b] = await Promise.all([request(q), request(q)]);
  const ticket = await a.json();
  assert.equal(ticket.status, "pending");
  assert.equal(ticket.id, (await b.json()).id);
  assert.equal((await call("a".repeat(43), "v2/poll", { deviceId })).status, 401);
  const take = async () => (await (await call(secret, "v2/poll", { deviceId })).json()).job;
  const job = await take();
  assert.equal(job.requestId, ticket.id);
  assert.equal(await take(), null);
  const commits = Array.from({ length: 100 }, () => ({ id: randomUUID(), parents: [randomUUID()], committedAt: pc.base.capturedAt }));
  commits[99]!.parents.push(randomUUID());
  const page = { commits, more: true, shallow: false, omitted: 0 };
  const send = (data: object) => call(secret, "v2/pages", { deviceId, job, page, ...data });
  assert.equal((await send({ page: { ...page, commits: [{ ...commits[0], subject: "未許可" }] } })).status, 409);
  for (let i = 0; i < 2; i++) assert.equal((await send({})).status, 200);
  const ready = await (await call(token, "v2/queries/" + ticket.id)).json();
  assert.equal(ready.status, "ready");
  assert.deepEqual(ready.page.commits[99].parents, commits[99]!.parents);
  assert.equal((await (await call(secret, "v2/roots", root)).json()).prefetch, false);
  const dayLater = Date.now() + 86400000;
  assert.equal((await readPage(database(), q, dayLater, false)).status, "ready");
  assert.equal((await readPage(database(), { ...q, cursor: ready.next }, dayLater, true)).status, "offline");
  assert.equal((await request({ ...work(0), cursor: ready.next })).status, 403);
  assert.equal((await (await request({ ...q, cursor: ready.next })).json()).status, "pending");
  const continuation = await take();
  assert.equal(continuation.offset, 100);
  root.project = randomUUID();
  await call(secret, "v2/roots", root);
  assert.equal((await send({ job: continuation })).status, 409);
  assert.equal((await (await request({ ...q, cursor: ready.next })).json()).status, "changed");
  // 旧版の依頼は枠を消費せず、有効な4件までは受け付ける。
  for (let i = 0; i < 4; i++) assert.equal((await request(work(i))).status, 200);
  const overloaded = await request(work(4));
  assert.equal(overloaded.status, 429);
  assert.equal(overloaded.headers.get("retry-after"), "15");
  const db = database();
  // 待機中に先頭の作業場所が消えても後続の依頼を確保できる。
  const removed = await (await request(work(0))).json();
  assert.ok(removed.id);
  assert.equal((await call(secret, "v2/sync", { ...example, ...pc.base, v: 2, seq: 2,
    rows: rows.slice(1), signals: [], details: null })).status, 200);
  const waiting = await take();
  assert.equal(waiting.placeId, rows[1]!.placeId);
  assert.equal((await db.doc("graphRequests/" + removed.id).get()).get("active"), false);
  assert.equal((await call(token, "v2/queries/" + removed.id)).status, 403);
  assert.equal((await request(work(4))).status, 200);
  const when = Date.now() + 91000;
  const late = await readPage(db, work(4), when, true);
  assert.equal(late.status, "pending");
  if ("id" in late) assert.equal((await checkRequest(db, late.id, when + 90000)).status, "expired");
  await call(token, "revoke", { deviceId });
  assert.equal((await call(token, "v2/queries/" + ticket.id)).status, 403);
  assert.equal((await send({ job: waiting })).status, 403);
  for (let i = 0; i < 3; i++) await cleanup(db, Date.now(), Date.now() + 10000);
  assert.equal((await db.doc("graphQueues/" + deviceId).get()).exists, false);
  for (const name of ["graphRequests", "graphPages", "graphCursors"]) {
    assert.equal((await db.collection(name).where("slotId", "==", slotId).get()).size, 0);
  }
});
