import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import { setTimeout as delay } from "node:timers/promises";
import { test, after } from "node:test";
import { GoogleAuthProvider, signInWithCredential, signInWithCustomToken } from "firebase/auth";
import { disableNetwork, doc, enableNetwork, getDocFromServer, setLogLevel, updateDoc } from "firebase/firestore";
import { checkHosts } from "../firebase/test/demo.ts";
import { database } from "../firebase/functions/src/core.ts";
import { commitSnapshot } from "../firebase/functions/src/windows.ts";
import { historyBroker } from "../firebase/functions/src/windows-history.ts";
import { historySource } from "../src/windows/history.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { gitLab } from "./git-lab.ts";
import { standard } from "../src/cloud-contract/automatic.ts";
import { decodeSnapshot, packetId, type Access, type Snapshot } from "../src/cloud-contract/windows.ts";
import { createLab } from "../src/probe/lab.ts";
import { client } from "../src/windows/probe/client.ts";
import { documents, observePlaces } from "../src/windows/reader.ts";
import { defaults } from "../src/cloud-contract/push.ts";
import { notification } from "../src/windows/notification.ts";
import { deliver, destination, openOutbox, prepare } from "../src/windows/sharing.ts";
import { samples } from "./board-fixture.ts";

checkHosts();
setLogLevel("silent");
const db = database();
after(() => db.terminate());

test("T10・T11・T14 送信から確定・再起動・受領までを通し、通知の重複・逆順・失効を検査する", async t => {
  const lab = createLab(), device = client("sender"), viewer = client("reader");
  let queue = openOutbox(lab.data);
  t.after(async () => {
    queue.close();
    lab.close();
    await Promise.all([device.close(), viewer.close()]);
  });
  const boardId = randomUUID(), pc = randomUUID(), slot = randomUUID(), uid = randomUUID(), sub = randomUUID();
  const { fields, options } = standard(slot);
  const grant: Access = { boardId, pc, generation: 1, slot, epoch: 2, fields, options };
  const { user } = await signInWithCredential(viewer.auth, GoogleAuthProvider.credential(JSON.stringify({
    sub, email: sub + "@example.invalid", email_verified: true,
  })));
  await signInWithCustomToken(device.auth, JSON.stringify({ uid, claims: { boardId, pc, generation: 1 } }));
  const root = db.doc("boardsV3/" + boardId);
  const machine = root.collection("machines").doc(pc);
  const permission = root.collection("grants").doc(slot);
  const view = root.collection("views").doc(slot);
  await Promise.all([
    root.set({ enabled: true, v: 3, revision: 1 }),
    root.collection("members").doc(user.uid).set({ enabled: true, role: "owner", expiresAt: new Date(Date.now() + 600000) }),
    machine.set({ enabled: true, uid, ownerUid: user.uid, generation: 1 }),
    permission.set({ enabled: true, pc, generation: 1, epoch: 2, fields, options }),
  ]);
  const target = destination(device.db, grant);
  const read = async (path = view.path) => (await getDocFromServer(doc(viewer.db, path))).data()!;
  const commit = (value: Snapshot) => commitSnapshot(db, boardId, pc, packetId(value));
  const contents = (value: Snapshot) => Buffer.from(JSON.stringify(value));
  const send = (value: Snapshot) => target.create(packetId(value), value, contents(value));
  const now = Date.now(), board = samples(t).confirmed();
  assert.ok(typeof prepare(queue, board, board.projects[0]!.id, grant, now) === "object");
  const pending = () => queue.prepare("SELECT body FROM stream").get()!.body as Uint8Array;
  const first = decodeSnapshot(pending(), grant)!;
  assert.equal(await deliver(queue, target, grant, () => grant, now), "受領待ち");
  assert.equal((await view.get()).exists, false);
  queue.close();
  queue = openOutbox(lab.data);
  assert.ok(pending());
  const directory = root.collection("directory").doc("current");
  const entry = { pc, generation: 1, epoch: 2, slot, name: "作業室", group: randomUUID(), project: "旅の手帳", fields, options };
  await directory.set({ v: 3, revision: 1, slots: [entry] });
  await root.collection("pulses").doc(pc).set({ generation: 1, receivedAt: new Date() });
  const reader = observePlaces(documents(viewer.db), boardId, Date.now, () => {});
  t.after(() => reader.close());
  const current = () => reader.current().slots[0];
  async function until(test: () => boolean) {
    for (let i = 0; i < 200 && !test(); i++) await delay(50);
    assert.ok(test());
  }
  await until(() => !!current()?.online && current()?.problem === "初回受信待ち");
  assert.equal(await commit(first), "accepted");
  assert.equal(await commit(first), "accepted");
  assert.equal((await machine.collection("inbox").doc(packetId(first)).get()).exists, false);
  assert.equal(await deliver(queue, target, grant, () => grant, now + 5000), "確定");
  assert.equal(pending(), null);
  const published = await read();
  assert.equal(published.rows.length, 26);
  const detail = view.path + "/details/" + published.version;
  assert.equal((await read(detail)).details.length, 26);
  await until(() => !!current()?.online && !!current()?.view);
  const firstPlace = first.rows[0]!.placeId;
  assert.equal((await reader.readDetail(slot, published.version, firstPlace))?.placeId, firstPlace);
  assert.equal((await reader.readTimeline(slot, published.version, firstPlace, null)).items[0]?.kind, "initial");
  await disableNetwork(viewer.db);
  await until(() => reader.current().state === "切断" && !current()?.online);
  assert.equal(current()?.view?.rows.length, 26);

  const failed = { id: randomUUID(), kind: "failed" as const, source: "codex" as const,
    placeId: firstPlace, occurredAt: first.capturedAt };
  const older = { ...first, seq: 2, signals: [{ ...failed, id: randomUUID() }] };
  const newer = { ...first, seq: 4, signals: [
    { ...failed, id: randomUUID(), occurredAt: new Date(now - 600000).toISOString() },
    { ...failed, id: randomUUID(), kind: "verification_failed" as const, taskId: randomUUID(), revision: 1,
      stage: "testing" as const, verification: "failed" as const },
    failed,
  ] };
  await send(older);
  await send(newer);
  assert.equal(await commit(newer), "accepted");
  assert.equal(await commit(older), "stale");
  await enableNetwork(viewer.db);
  await until(() => current()?.view?.version === packetId(newer) && !!current()?.online);
  assert.deepEqual((await reader.readTimeline(slot, packetId(newer), firstPlace, null)).items.map(i => i.kind), ["gap", "initial"]);
  await assert.rejects(reader.readDetail(slot, published.version, firstPlace));
  assert.equal((await read()).version, packetId(newer));
  const notices = () => reader.readNotices(slot, packetId(newer), null);
  const history = await notices();
  assert.deepEqual(history.items.map(n => n.historyOnly), [false, true, true]);
  const n = history.items[0]!;
  const feed = root.collection("feeds").doc("slot_" + slot).collection("notices");
  const path = feed.doc(n.id).path;
  assert.equal(n.signal.id, failed.id);
  assert.equal(Date.parse(n.expiresAt), (await read()).receivedAt.toMillis() + 14 * 86400000);
  assert.equal((await read(path)).readAt, null);
  await assert.rejects(updateDoc(doc(viewer.db, path), { readAt: new Date() }), { code: "permission-denied" });
  const at = Date.parse(n.createdAt);
  const prompt = notification(n, current()!, defaults, at);
  assert.deepEqual(prompt, { id: n.id, title: "Worktree Board", body: "ボードに新しいお知らせがあります。" });
  assert.equal(notification({ ...n, id: "開発中の作業" }, current()!, defaults, at), undefined);
  // どの実行時刻でも、日をまたぐ休止時間に入る側のタイムゾーンを選ぶ。
  const zone = new Date(at).getUTCHours() < 12 ? "UTC" : "Etc/GMT+12";
  const quiet = { start: "21:00", end: "12:00", zone };
  assert.equal(notification(n, current()!, { ...defaults, quiet }, at), undefined);
  assert.equal(notification(n, current()!, null, at), undefined);
  assert.equal(notification(n, current()!, { ...defaults, devices: [randomUUID()] }, at), undefined);
  assert.equal(notification(n, current()!, { ...defaults, groups: [randomUUID()] }, at), undefined);
  assert.equal(notification(n, current()!, { ...defaults, kinds: [] }, at), undefined);
  assert.equal(notification(n, current()!, defaults, now + 600000), undefined);
  assert.equal(notification({ ...n, readAt: n.createdAt }, current()!, defaults, at), undefined);
  assert.equal(notification(n, { ...current()!, online: false }, defaults, at), undefined);
  assert.equal(notification(n, { ...current()!, epoch: 3 }, defaults, at), undefined);
  assert.equal(notification(history.items[1]!, current()!, defaults, at), undefined);
  await assert.rejects(read(detail), { code: "permission-denied" });
  await machine.collection("receipts").doc(packetId(newer)).delete();
  const other = { ...newer, rows: [], details: [] };
  await send(other);
  assert.equal(await commit(other), "conflict");
  assert.equal((await read()).rows.length, 26);

  const partial = { ...other, seq: 5, quality: "partial" as const,
    signals: [failed, ...Array.from({ length: 19 }, () => ({ ...failed, id: randomUUID() }))] };
  await send(partial);
  assert.equal(await commit(partial), "partial");
  const kept = await read();
  assert.equal(kept.version, packetId(newer));
  assert.equal(kept.rows.length, 26);
  assert.equal(kept.quality, "partial");
  await until(() => current()?.view?.quality === "partial");
  const page = await notices();
  assert.equal(page.items.length, 20);
  assert.ok(page.items.slice(0, 19).every(s => s.historyOnly));
  assert.deepEqual(page.items[19], n);
  assert.equal(notification(n, current()!, defaults, at), undefined);
  assert.ok(page.next);
  assert.deepEqual((await reader.readNotices(slot, packetId(newer), page.next)).items, history.items.slice(1));
  assert.equal((await feed.get()).size, 22);

  const bad = { ...first, seq: 6, raw: "不明な項目" };
  await send(bad);
  assert.equal(await commit(bad), "rejected");
  const late = { ...first, seq: 7 };
  await send(late);
  // 許可を変えたときは目録も同時に改訂する。購読中の旧文書を再利用しない。
  await db.batch().update(permission, { epoch: 3, fields: [] })
    .update(root, { revision: 2 }).update(directory, { revision: 2, slots: [] }).commit();
  await until(() => !reader.current().slots.length);
  assert.equal(await commit(late), "rejected");
  await assert.rejects(read(path), { code: "permission-denied" });
  await assert.rejects(notices());
  await assert.rejects(read(), { code: "permission-denied" });
  const excess = { ...first, epoch: 3 };
  await assert.rejects(send(excess), /接続先の不一致/);
  const reduced = destination(device.db, { ...grant, epoch: 3 });
  await reduced.create(packetId(excess), excess, contents(excess));
  assert.equal(await commit(excess), "rejected");
  assert.equal((await view.get()).get("version"), packetId(newer));
  await assert.rejects(send({ ...first, seq: 8 }), { code: "permission-denied" });
  const valid = { ...excess, seq: 2, rows: [], details: [], signals: [{ ...failed, id: randomUUID() }] };
  await reduced.create(packetId(valid), valid, contents(valid));
  assert.equal(await commit(valid), "accepted");
  assert.equal((await read()).rows.length, 0);
  assert.equal((await read()).noticeHead, null);
  assert.equal((await feed.get()).size, 22);
  const revoked = { ...valid, seq: 3 };
  await reduced.create(packetId(revoked), revoked, contents(revoked));
  await machine.update({ enabled: false });
  assert.equal(await commit(revoked), "rejected");
  await assert.rejects(read(), { code: "permission-denied" });
  await root.collection("members").doc(user.uid).update({ enabled: false });
  await db.batch().update(root, { revision: 3 }).update(directory, { revision: 3 }).commit();
  await until(() => reader.current().state === "権限失効" && !reader.current().slots.length);
});

test("T13 一時 Git の100件目をマージにし、依頼の期限、重複、別 PC と親順を照合する", { timeout: 60000 }, async t => {
  const lab = gitLab(t);
  const a = lab.commit(lab.linked, "旅程.txt"), b = lab.commit(lab.main, "予約.txt");
  lab.git(lab.linked, "merge", "--no-ff", "main", "-m", "合流");
  const merge = lab.git(lab.linked, "rev-parse", "HEAD");
  const input = Array.from({ length: 99 }, (_, i) => [
    "commit refs/heads/long", "committer Board <board@example.invalid> " + (1760000000 + i) + " +0900",
    "data 4", "test", ...(!i ? ["from " + merge] : []), "",
  ].join("\n")).join("\n");
  execFileSync("git", ["fast-import", "--quiet"], { cwd: lab.main, env: lab.env, input, windowsHide: true });
  lab.git(lab.linked, "switch", "long");
  const before = lab.git(lab.main, "show-ref");
  const config = settings();
  config.save(lab.configs({}));
  let reads = 0;
  const service = boardService(lab.db, config, async (...args) => { reads++; return lab.run(...args); });
  await service.rescan({});
  const snapshot = service.confirmed();
  const boardId = randomUUID(), pc = randomUUID(), slot = randomUUID(), sub = randomUUID(), uid = randomUUID();
  const { fields, options } = standard(slot, ["history"]);
  const grant = { boardId, pc, slot, fields, options, generation: 1, epoch: 1 };
  const viewer = client("history-reader"), device = client("history-sender");
  using queue = openOutbox(lab.data);
  t.after(async () => {
    await Promise.all([viewer.close(), device.close()]);
  });
  const { user } = await signInWithCredential(viewer.auth, GoogleAuthProvider.credential(JSON.stringify({
    sub, email: sub + "@example.invalid", email_verified: true,
  })));
  await signInWithCustomToken(device.auth, JSON.stringify({ uid, claims: { boardId, pc, generation: 1 } }));
  const people = { uid: user.uid, email_verified: true, firebase: { sign_in_provider: "google.com" } };
  const machine = { boardId, uid, pc, generation: 1, firebase: { sign_in_provider: "custom" } };
  const root = db.doc("boardsV3/" + boardId), registration = root.collection("machines").doc(pc);
  const permission = root.collection("grants").doc(slot), heart = root.collection("pulses").doc(pc);
  let now = Date.now();
  const display = { pc, slot, fields, options, generation: 1, epoch: 1, name: "デスク", project: "旅行", group: randomUUID() };
  await Promise.all([
    root.set({ v: 3, enabled: true, revision: 1 }),
    root.collection("members").doc(user.uid).set({ enabled: true, role: "owner", expiresAt: new Date(now + 1800000) }),
    root.collection("directory").doc("current").set({ v: 3, revision: 1, slots: [display] }),
    heart.set({ generation: 1, receivedAt: new Date(now) }),
    registration.set({ uid, generation: 1, enabled: true, ownerUid: user.uid }),
    permission.set({ pc, generation: 1, epoch: 1, enabled: true, fields, options }),
  ]);
  assert.equal(typeof prepare(queue, snapshot, snapshot.projects[0]!.id, grant, now), "object");
  let enabled = true;
  const answer = await historySource(queue, service, grant, () => enabled ? grant : "停止", () => now);
  assert.ok(answer);
  const value = decodeSnapshot(queue.prepare("SELECT body FROM stream").get()!.body as Uint8Array, grant)!;
  const version = packetId(value), placeId = value.rows.find(r => !r.main)!.placeId;
  assert.equal(await deliver(queue, destination(device.db, grant), grant, () => grant, now), "受領待ち");
  assert.equal(await commitSnapshot(db, boardId, pc, version), "accepted");
  const reader = observePlaces(documents(viewer.db), boardId, () => now, () => {});
  t.after(() => reader.close());
  for (let i = 0; i < 100 && !reader.current().slots[0]?.online; i++) await delay(50);
  assert.ok(reader.current().slots[0]?.online);

  const broker = historyBroker(db, boardId, () => now);
  const query = { slot, version, kind: "worktreeGraph" as const, placeId, cursor: null };
  await assert.rejects(broker.request({ ...people, uid: randomUUID() }, query));
  await assert.rejects(broker.request(people, { ...query, cursor: randomUUID() }));
  await assert.rejects(broker.request(people, { ...query, args: ["--all"] }));
  const first = await broker.request(people, query);
  assert.equal(first.status, "pending");
  assert.deepEqual(await broker.request(people, query), first);
  const request = registration.collection("requests").doc(first.requestId);
  assert.ok((await getDocFromServer(doc(device.db, request.path))).exists());
  await assert.rejects(getDocFromServer(doc(viewer.db, request.path)), { code: "permission-denied" });
  await assert.rejects(broker.claim({ ...machine, uid: randomUUID() }, first.requestId));
  const job = await broker.claim(machine, first.requestId);
  assert.ok(job);
  assert.equal(await broker.claim(machine, first.requestId), null);
  reads = 0;
  for (const change of [{ pc: randomUUID() }, { boardId: randomUUID() }, { path: lab.main }, { epoch: 2 },
    { query: { ...query, cursor: randomUUID() } }, { query: { ...query, placeId: randomUUID() } },
    { query: { ...query, offset: 100 } }, { query: { ...query, version: version + "1" } }]) {
    assert.equal(await answer({ ...job, ...change }), undefined);
  }
  enabled = false;
  assert.equal(await answer(job), undefined);
  enabled = true;
  now += 30000;
  assert.equal(await answer(job), undefined);
  assert.equal(reads, 0);
  const active = await broker.claim(machine, first.requestId);
  assert.ok(active && active.lease !== job.lease);
  const [page, duplicate] = await Promise.all([answer(active), answer(active)]);
  assert.ok(page && page.next);
  assert.equal(page, duplicate);
  assert.equal(page.page.commits.length, 100);
  assert.equal(page.page.commits[99]!.oid, merge);
  await assert.rejects(broker.finish(machine, job, page));
  await broker.finish(machine, active, page);
  assert.deepEqual(await broker.request(people, query), { status: "ready" });
  const shown = await reader.readGraph(query);
  assert.equal(shown.next, page.next);
  assert.equal(shown.page.commits[99]!.parents.length, 2);
  const more = { ...query, cursor: page.next };
  const project = { ...query, kind: "projectGraph" as const, placeId: null };
  await assert.rejects(broker.request(people, { ...project, cursor: page.next }));
  const second = await broker.request(people, more);
  assert.equal(second.status, "pending");
  const lease = await broker.claim(machine, second.requestId);
  assert.ok(lease);
  const next = await answer(lease);
  assert.ok(next);
  await assert.rejects(broker.finish(machine, lease, { ...next, root: randomUUID() }));
  await broker.finish(machine, lease, next);
  const rest = await reader.readGraph(more);
  assert.deepEqual(shown.page.commits[99]!.parents.map(parent => rest.page.commits.find(c => c.id === parent)?.oid), [a, b]);
  assert.equal(rest.next, null);
  const expired = await broker.request(people, project);
  assert.equal(expired.status, "pending");
  now += 90000;
  await assert.rejects(broker.claim(machine, expired.requestId));
  const last = await broker.request(people, project);
  assert.equal(last.status, "pending");
  const ticket = await broker.claim(machine, last.requestId);
  const result = await answer(ticket);
  assert.ok(result);
  await permission.update({ enabled: false });
  await assert.rejects(broker.finish(machine, ticket, result));
  await permission.update({ enabled: true });
  now += 60000;
  assert.deepEqual(await broker.request(people, project), { status: "offline" });
  assert.deepEqual(await broker.request(people, query), { status: "ready" });
  assert.equal((await reader.readGraph(query)).page.commits.length, 100);
  assert.equal(lab.git(lab.main, "show-ref"), before);
  assert.equal(lab.git(lab.linked, "status", "--porcelain"), "");
});
