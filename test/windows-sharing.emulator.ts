import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { test, after } from "node:test";
import { GoogleAuthProvider, signInWithCredential, signInWithCustomToken } from "firebase/auth";
import { doc, getDocFromServer, setLogLevel } from "firebase/firestore";
import { checkHosts } from "../firebase/test/demo.ts";
import { database } from "../firebase/functions/src/core.ts";
import { commitSnapshot } from "../firebase/functions/src/windows.ts";
import { standard } from "../src/cloud-contract/automatic.ts";
import { decodeSnapshot, packetId, type Access, type Snapshot } from "../src/cloud-contract/windows.ts";
import { createLab } from "../src/probe/lab.ts";
import { client } from "../src/windows/probe/client.ts";
import { deliver, destination, openOutbox, prepare } from "../src/windows/sharing.ts";
import { samples } from "./board-fixture.ts";

checkHosts();
setLogLevel("silent");
const db = database();
after(() => db.terminate());

test("T10・T11 送信から確定・再起動・受領までを通し、逆順・重複・失効後の受信を検査する", async t => {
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
  assert.equal(await commit(first), "accepted");
  assert.equal(await commit(first), "accepted");
  assert.equal((await machine.collection("inbox").doc(packetId(first)).get()).exists, false);
  assert.equal(await deliver(queue, target, grant, () => grant, now + 5000), "確定");
  assert.equal(pending(), null);
  const published = await read();
  assert.equal(published.rows.length, 26);
  const detail = view.path + "/details/" + published.version;
  assert.equal((await read(detail)).details.length, 26);

  const older = { ...first, seq: 2 };
  const newer = { ...first, seq: 4 };
  await send(older);
  await send(newer);
  assert.equal(await commit(newer), "accepted");
  assert.equal(await commit(older), "stale");
  assert.equal((await read()).version, packetId(newer));
  await assert.rejects(read(detail), { code: "permission-denied" });
  await machine.collection("receipts").doc(packetId(newer)).delete();
  const other = { ...newer, rows: [], details: [] };
  await send(other);
  assert.equal(await commit(other), "conflict");
  assert.equal((await read()).rows.length, 26);

  const partial = { ...other, seq: 5, quality: "partial" as const };
  await send(partial);
  assert.equal(await commit(partial), "partial");
  const kept = await read();
  assert.equal(kept.version, packetId(newer));
  assert.equal(kept.rows.length, 26);
  assert.equal(kept.quality, "partial");

  const bad = { ...first, seq: 6, raw: "不明な項目" };
  await send(bad);
  assert.equal(await commit(bad), "rejected");
  const late = { ...first, seq: 7 };
  await send(late);
  await permission.update({ epoch: 3, fields: [] });
  assert.equal(await commit(late), "rejected");
  await assert.rejects(read(), { code: "permission-denied" });
  const excess = { ...first, epoch: 3 };
  await assert.rejects(send(excess), /接続先の不一致/);
  const reduced = destination(device.db, { ...grant, epoch: 3 });
  await reduced.create(packetId(excess), excess, contents(excess));
  assert.equal(await commit(excess), "rejected");
  assert.equal((await view.get()).get("version"), packetId(newer));
  await assert.rejects(send({ ...first, seq: 8 }), { code: "permission-denied" });
  const valid = { ...excess, seq: 2, rows: [], details: [] };
  await reduced.create(packetId(valid), valid, contents(valid));
  assert.equal(await commit(valid), "accepted");
  assert.equal((await read()).rows.length, 0);
  const revoked = { ...valid, seq: 3 };
  await reduced.create(packetId(revoked), revoked, contents(revoked));
  await machine.update({ enabled: false });
  assert.equal(await commit(revoked), "rejected");
  await assert.rejects(read(), { code: "permission-denied" });
});
