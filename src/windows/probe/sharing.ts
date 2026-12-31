import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, type TestContext } from "node:test";
import { GoogleAuthProvider, signInWithCredential, signInWithCustomToken } from "firebase/auth";
import { Bytes, Timestamp, collectionGroup, doc, getDocFromServer, getDocsFromServer,
  onSnapshot, serverTimestamp, setDoc, setLogLevel } from "firebase/firestore";
import { checkHosts, firestore } from "../../../firebase/test/demo.ts";
import { client } from "./client.ts";

checkHosts();
setLogLevel("silent");
const denied = { code: "permission-denied" };
const future = new Date(Date.now() + 600000);
const past = new Date(Date.now() - 60000);
type Account = ReturnType<typeof client>;
type Data = Record<string, string | number | boolean | null | Date | string[]>;

function field(value: Data[string]): object {
  if (value === null) return { nullValue: null };
  if (value instanceof Date) return { timestampValue: value.toISOString() };
  if (Array.isArray(value)) return { arrayValue: { values: value.map(field) } };
  if (typeof value === "boolean") return { booleanValue: value };
  if (typeof value === "number") return { integerValue: String(value) };
  return { stringValue: value };
}

async function request(path: string, method: string, token: string | null, data: Data = { sample: true }) {
  const fields = Object.fromEntries(Object.entries(data).map(([k, v]) => [k, field(v)]));
  const response = await fetch(firestore + "/" + path, {
    method, redirect: "error", signal: AbortSignal.timeout(15000),
    headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
    body: method === "PATCH" ? JSON.stringify({ fields }) : null,
  });
  await response.arrayBuffer();
  return response.status;
}

async function seed(path: string, data: Data) {
  assert.equal(await request(path, "PATCH", "owner", data), 200, path);
}

async function fixture(t: TestContext) {
  const boardId = randomUUID(), pc = randomUUID(), otherPc = randomUUID();
  const slot = randomUUID(), otherSlot = randomUUID();
  const root = "boardsV3/" + boardId, view = root + "/views/" + slot;
  const machine = root + "/machines/" + pc, permission = root + "/grants/" + slot;
  const directory = root + "/directory/current", pulse = root + "/pulses/" + pc;
  const receipt = machine + "/receipts/first", job = machine + "/requests/first";
  const detail = view + "/details/rev1", event = view + "/events/one", page = view + "/pages/first";
  const notice = root + "/feeds/slot_" + slot + "/notices/one";
  const offline = root + "/feeds/pc_" + pc + "/notices/two";
  function account() {
    const user = client(randomUUID());
    t.after(() => user.close());
    return user;
  }
  async function google() {
    const user = account(), sub = randomUUID();
    await signInWithCredential(user.auth, GoogleAuthProvider.credential(JSON.stringify({
      sub, email: sub + "@example.invalid", email_verified: true,
    })));
    return user;
  }
  async function device(id: string, uid: string = randomUUID(), generation = 1, board = boardId) {
    const user = account();
    await signInWithCustomToken(user.auth, JSON.stringify({ uid, claims: { boardId: board, pc: id, generation } }));
    return user;
  }
  const [owner, viewer, revoked, a, b] = await Promise.all([google(), google(), google(), device(pc), device(otherPc)]);
  const member = (user: Account) => root + "/members/" + user.auth.currentUser!.uid;
  const access = { enabled: true, role: "viewer", expiresAt: future };
  const registration = { uid: a.auth.currentUser!.uid, ownerUid: owner.auth.currentUser!.uid, enabled: true, generation: 1 };
  const grant = { pc, generation: 1, epoch: 2, enabled: true, options: ["detail", "timeline", "worktreeGraph"] };
  const record = { v: 3, pc, generation: 1, epoch: 2, version: "rev1", expiresAt: future };
  const config = { enabled: true, v: 3, revision: 1 };
  await Promise.all([
    seed(root, config), seed(member(owner), { ...access, role: "owner" }), seed(member(viewer), access),
    seed(member(revoked), { ...access, enabled: false }), seed(machine, registration),
    seed(root + "/machines/" + otherPc, { ...registration, uid: b.auth.currentUser!.uid }),
    seed(permission, grant), seed(root + "/grants/" + otherSlot, { ...grant, pc: otherPc }),
    seed(directory, { v: 3, revision: 1 }), seed(view, record), seed(detail, record), seed(event, record),
    seed(page, { ...record, kind: "worktreeGraph" }), seed(notice, { ...record, slot }),
    seed(offline, { ...record, slot: null }), seed(receipt, { v: 3, generation: 1, expiresAt: future }),
    seed(job, { ...record, slot, kind: "worktreeGraph" }),
  ]);
  const read = (user: Account, path: string) => getDocFromServer(doc(user.db, path));
  const put = (user: Account, path: string, data: object) => setDoc(doc(user.db, path), data);
  const heartbeat = { generation: 1, receivedAt: serverTimestamp() };
  const packet = { v: 3, slot, generation: 1, epoch: 2, kind: "snapshot", seq: 1,
    receivedAt: serverTimestamp(), body: Bytes.fromUint8Array(Buffer.from("{}")) };
  const inbox = (p: Pick<typeof packet, "slot" | "epoch" | "kind" | "seq">) => machine + "/inbox/" + [p.slot, p.epoch, p.kind, p.seq].join("_");
  return { root, pc, otherPc, slot, otherSlot, view, machine, permission, directory, pulse, receipt, job,
    detail, event, page, notice, offline, account, device, owner, viewer, revoked, a, b, member, access,
    registration, grant, record, config, read, put, heartbeat, packet, inbox };
}

test("T09 同梱 SDK で閲覧と送信を分け、自 PC の受領欄の作成前から購読できる", async t => {
  const f = await fixture(t);
  for (const user of [f.owner, f.viewer]) {
    for (const path of [f.directory, f.view, f.detail, f.event, f.page, f.notice, f.offline]) {
      assert.ok((await f.read(user, path)).exists(), path);
    }
    assert.equal((await f.read(user, f.pulse)).exists(), false);
    await assert.rejects(getDocsFromServer(collectionGroup(user.db, "notices")), denied);
  }
  await f.put(f.a, f.pulse, f.heartbeat);
  await f.put(f.a, f.pulse, f.heartbeat);
  assert.ok((await f.read(f.viewer, f.pulse)).data()?.receivedAt instanceof Timestamp);
  assert.ok((await f.read(f.a, f.job)).exists());
  const inbox = f.inbox(f.packet), receipt = inbox.replace("/inbox/", "/receipts/");
  const waiting = Promise.withResolvers<void>(), confirmed = Promise.withResolvers<void>();
  const fail = Promise.withResolvers<never>();
  const stop = onSnapshot(doc(f.a.db, receipt), snap => {
    if (snap.metadata.fromCache) return;
    if (!snap.exists()) waiting.resolve();
    else if (snap.data().accepted === true) confirmed.resolve();
  }, fail.reject);
  t.after(stop);
  await Promise.race([waiting.promise, fail.promise]);
  await f.put(f.a, inbox, f.packet);
  await assert.rejects(f.put(f.a, inbox, f.packet), denied);
  await assert.rejects(f.read(f.a, inbox), denied);
  await seed(receipt, { v: 3, generation: 1, expiresAt: future, accepted: true });
  await Promise.race([confirmed.promise, fail.promise]);
  stop();
  for (const kind of ["events", "worktreeGraph"]) {
    const p = { ...f.packet, kind };
    await f.put(f.a, f.inbox(p), p);
  }
  const second = { ...f.packet, slot: f.otherSlot };
  await f.put(f.b, f.inbox(second).replace(f.pc, f.otherPc), second);
});

test("T09 登録の帰属、世代、枠、送信文書の ID・時刻・項目・上限を強制する", async t => {
  const f = await fixture(t);
  const id = f.inbox(f.packet);
  const expired = await f.device(f.pc, f.registration.uid, 0);
  const wrongBoard = await f.device(f.pc, f.registration.uid, 1, randomUUID());
  const wrongUser = await f.device(f.pc);
  for (const user of [f.account(), f.viewer, f.owner, f.revoked, f.b, expired, wrongBoard, wrongUser]) {
    await assert.rejects(f.put(user, f.pulse, f.heartbeat), denied);
    await assert.rejects(f.put(user, id, f.packet), denied);
    await assert.rejects(f.read(user, f.receipt), denied);
    await assert.rejects(f.read(user, f.job), denied);
  }
  await assert.rejects(f.put(f.a, f.pulse, { ...f.heartbeat, extra: 1 }), denied);
  await assert.rejects(f.put(f.a, f.pulse, { ...f.heartbeat, receivedAt: past }), denied);
  await assert.rejects(f.put(f.a, f.pulse, { ...f.heartbeat, generation: 2 }), denied);
  await assert.rejects(f.put(f.a, id + "_extra", f.packet), denied);
  for (const changes of [{ v: 4 }, { generation: 2 }, { seq: 0 }, { seq: 1.5 }, { slot: f.otherSlot },
    { epoch: 1 }, { kind: "unknown" }, { kind: "projectGraph" }, { extra: true }, { receivedAt: past },
    { body: Bytes.fromUint8Array(Buffer.alloc(0)) }, { body: Bytes.fromUint8Array(Buffer.alloc(524289)) },
    { kind: "events", body: Bytes.fromUint8Array(Buffer.alloc(131073)) }]) {
    const packet = { ...f.packet, ...changes };
    await assert.rejects(f.put(f.a, f.inbox(packet), packet), denied);
  }
  await assert.rejects(f.put(f.a, id, { ...f.packet, body: "文字列" }), denied);
  await f.put(f.a, id, f.packet);
});

test("T09 期限切れ、許可縮小、版の変更、端末と本人の失効を読み書きに反映する", async t => {
  const f = await fixture(t);
  const blocked = async (user: Account, ...paths: string[]) => {
    for (const path of paths) await assert.rejects(f.read(user, path), denied, path);
  };
  const stop = async () => {
    await blocked(f.a, f.receipt, f.job);
    await assert.rejects(f.put(f.a, f.pulse, f.heartbeat), denied);
    await assert.rejects(f.put(f.a, f.inbox(f.packet), f.packet), denied);
    await blocked(f.viewer, f.view, f.offline, f.pulse);
  };
  await f.put(f.a, f.pulse, f.heartbeat);
  await seed(f.member(f.viewer), { ...f.access, expiresAt: past });
  await blocked(f.viewer, f.directory, f.view);
  await seed(f.member(f.viewer), f.access);
  await seed(f.view, { ...f.record, version: "rev2" });
  await blocked(f.viewer, f.detail, f.page);
  assert.ok((await f.read(f.viewer, f.event)).exists());
  await seed(f.view, f.record);
  await seed(f.permission, { ...f.grant, options: [] });
  await blocked(f.viewer, f.detail, f.page, f.event);
  await blocked(f.a, f.job);
  const packet = { ...f.packet, kind: "events" };
  await assert.rejects(f.put(f.a, f.inbox(packet), packet), denied);
  assert.ok((await f.read(f.viewer, f.view)).exists());
  await seed(f.permission, { ...f.grant, epoch: 3 });
  await blocked(f.viewer, f.view, f.detail, f.event, f.page, f.notice);
  await blocked(f.a, f.job);
  await assert.rejects(f.put(f.a, f.inbox(f.packet), f.packet), denied);
  assert.ok((await f.read(f.a, f.receipt)).exists());
  await seed(f.permission, f.grant);
  await seed(f.machine, { ...f.registration, enabled: false });
  await stop();
  await seed(f.machine, { ...f.registration, generation: 2 });
  await stop();
  await seed(f.machine, f.registration);
  await seed(f.member(f.owner), f.access);
  await stop();
  await seed(f.member(f.owner), { ...f.access, role: "owner" });
  await seed(f.root, { ...f.config, revision: 2 });
  await blocked(f.viewer, f.directory);
  for (const path of [f.view, f.detail, f.event, f.page, f.notice, f.offline, f.job, f.receipt]) {
    await seed(path, { ...f.record, slot: f.slot, kind: "worktreeGraph", expiresAt: past });
    await blocked(path === f.job || path === f.receipt ? f.a : f.viewer, path);
  }
  await seed(f.root, { ...f.config, v: 4 });
  await blocked(f.owner, f.directory);
  await assert.rejects(f.put(f.a, f.pulse, f.heartbeat), denied);
});

test("T09 6種類の資格と旧版を含む保存先を照合し、許可のない取得・列挙・作成・更新・削除を拒否する",
  { timeout: 120000 }, async t => {
    const f = await fixture(t);
    const published = [f.directory, f.pulse, f.view, f.detail, f.event, f.page, f.notice, f.offline];
    const inbound = [f.receipt, f.job];
    const hidden = [f.root, f.member(f.viewer), f.machine, f.permission, f.inbox(f.packet),
      f.root + "/delivery/one", f.root + "/management/one", f.root + "/pending/one",
      f.view + "/unknown/one", "boardsV3/other/directory/current"];
    const legacy = ["cleanup", "connections", "devices", "grants", "graphCursors", "graphPages",
      "graphQueues", "graphRequests", "graphRoots", "groupAliases", "groups", "management", "matches",
      "notices", "progressEvents", "retryJobs", "slotDisplays", "snapshots", "subscriptions", "viewDetails",
      "viewGrants"].map(name => name + "/sample");
    await f.put(f.a, f.pulse, f.heartbeat);
    await f.put(f.a, f.inbox(f.packet), f.packet);
    for (const path of [...legacy, ...hidden.slice(5)]) await seed(path, { sample: true });
    const actors = { 未認証: null, 閲覧者: f.viewer, 本人: f.owner, 登録PC: f.a, 別PC: f.b, 失効済み: f.revoked };
    for (const [name, actor] of Object.entries(actors)) {
      const token = actor ? await actor.auth.currentUser!.getIdToken() : null;
      const allowed = actor === f.viewer || actor === f.owner ? published : actor === f.a ? inbound : [];
      for (const path of [...published, ...inbound, ...hidden, ...legacy]) {
        const collection = path.slice(0, path.lastIndexOf("/"));
        const expect = async (method: string, target: string, status: number) => {
          assert.equal(await request(target, method, token), status, name + " " + method + " " + target);
        };
        // 同じ文書の更新と削除が競合すると、拒否の検査より先に競合エラーになる。
        await expect("GET", path, allowed.includes(path) ? 200 : 403);
        await expect("GET", collection, 403);
        await expect("PATCH", path + "-new", 403);
        await expect("PATCH", path, 403);
        await expect("DELETE", path, 403);
      }
    }
  });
