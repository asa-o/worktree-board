import { randomUUID } from "node:crypto";
import { snapshots } from "./snapshots.ts";
import { history, markRead, unread } from "./notices.ts";
import { subscriptions } from "./subscriptions.ts";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { deviceInfo, editGroup, grant, revoke, summary, type Slot } from "../../../src/cloud-contract/owner.ts";
import { database, iso, Refusal, type Stored } from "./core.ts";

export function retire(db: Firestore, tx: Transaction, pc: Stored, slotId: string | undefined, now: string) {
  if (!pc.active || slotId && !pc.slots[slotId]) throw new Refusal();
  const key = slotId ?? pc.deviceId;
  for (const id of slotId ? [slotId] : Object.keys(pc.slots)) {
    delete pc.slots[id];
    tx.set(db.collection("grants").doc(id), { deviceId: pc.deviceId, active: false });
    tx.delete(db.collection("snapshots").doc(id));
  }
  if (!Object.keys(pc.slots).length) pc.offlineAt = null;
  tx.set(db.collection("cleanup").doc(key), { deviceId: pc.deviceId, slotId: slotId ?? null, due: now });
  tx.set(db.collection("devices").doc(pc.deviceId), slotId ? pc : { active: false });
}

async function register(input: unknown, add: boolean) {
  const db = database();
  const { registration: p, name, groups } = grant.parse(input);
  const ref = db.collection("devices").doc(p.deviceId);
  await db.runTransaction(async tx => {
    const current = (await tx.get(ref)).data() as Stored | undefined;
    if (add ? !current?.active || current.digest !== p.digest : !!current) throw new Refusal(409);
    if (!add && (await tx.get(db.collection("devices").where("active", "==", true).limit(5))).size >= 5) {
      throw new Refusal(409);
    }
    const slots: Record<string, Slot> = current?.slots ?? {};
    if (Object.keys(slots).length + p.slots.length > 16) throw new Refusal(409);
    const refs = p.slots.map(s => db.collection("grants").doc(s.slotId));
    if ((await tx.getAll(...refs)).some(d => d.exists)) throw new Refusal(409);
    for (const groupId of new Set(Object.values(groups))) {
      if (!(await tx.get(db.collection("groups").doc(groupId))).exists) throw new Refusal();
    }
    for (const { slotId, fields } of p.slots) {
      slots[slotId] = { fields, groupId: groups[slotId]!, health: "pending", receivedAt: null, skew: false, version: 0 };
    }
    for (const r of refs) tx.create(r, { deviceId: p.deviceId, active: true });
    tx.set(ref, current ? { ...current, slots } : {
      deviceId: p.deviceId, digest: p.digest, active: true, name, seq: 0, lastSeen: null, slots,
    });
  });
  return { ok: true };
}

export async function ownerRoute(method: string, path: string, input: unknown, query: unknown, now: number) {
  const db = database();
  if (method === "GET" && path === "/v1/snapshots") return snapshots(query, now);
  if (path === "/v1/subscriptions" || path === "/v1/subscriptions/test") {
    return subscriptions(db, method, input, now, path.endsWith("/test"));
  }
  if (method === "GET" && path === "/v1/notices") return history(db, query, now);
  if (method === "POST" && path === "/v1/notices/read") return markRead(db, input, now);
  if (method === "GET" && path === "/v1/summary") {
    const [groups, devices, cleanup] = await Promise.all([
      db.collection("groups").get(), db.collection("devices").where("active", "==", true).get(), db.collection("cleanup").get(),
    ]);
    return summary.parse({ now: iso(now), groups: groups.docs.map(d => d.data()),
      devices: devices.docs.map(d => {
        const { deviceId, name, lastSeen, slots } = d.data();
        return deviceInfo.parse({ deviceId, name, lastSeen, slots });
      }), unread: await unread(db, devices.docs.map(d => d.data() as Stored), now, !cleanup.empty), deleting: cleanup.docs.map(d => d.id) });
  }
  if (method === "POST") {
    if (path === "/v1/groups") {
      const data = editGroup.parse(input);
      const groupId = data.groupId ?? randomUUID();
      const ref = db.collection("groups").doc(groupId);
      if (data.groupId) await ref.update({ name: data.name });
      else await ref.create({ groupId, name: data.name });
      return { groupId };
    }
    if (path === "/v1/devices" || path === "/v1/slots") return register(input, path === "/v1/slots");
    if (path === "/v1/revoke") {
      const { deviceId, slotId } = revoke.parse(input);
      await db.runTransaction(async tx => {
        const pc = (await tx.get(db.collection("devices").doc(deviceId))).data() as Stored | undefined;
        if (!pc) throw new Refusal();
        retire(db, tx, pc, slotId, iso(now));
      });
      return { ok: true };
    }
  }
  throw new Refusal(404);
}
