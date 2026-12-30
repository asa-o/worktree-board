import { randomUUID } from "node:crypto";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { allowed, defaults, list, subscribe, targetDevice, type Registered } from "../../../src/cloud-contract/push.ts";
import type { Kind } from "../../../src/cloud-contract/notices.ts";
import { env, hash, iso, Refusal } from "./core.ts";
import { personalRef } from "./viewers.ts";

export type Subscription = Registered & { uid?: string; active: boolean; fid: string; recent?: Record<string, number[]> };
export type Attempt = {
  generation: number; count: number; next: string | null; lease?: string; finishedAt?: string;
  status: "pending" | "leased" | "accepted" | "retry" | "expired" | "invalid" | "skipped" | "failed";
};
export type Delivery = Record<string, Attempt>;
export const enabled = () => !!env.BOARD_OWNER_UID && env.BOARD_PUSH_ENABLED === "true";
export const lifetime = 90 * 86400000;
export async function recipients(db: Firestore, tx: Transaction) {
  if (!enabled()) return [];
  const docs = await tx.get(db.collection("subscriptions").where("active", "==", true).limit(5));
  return docs.docs.map(d => d.data() as Subscription);
}
export function targets(items: Subscription[], kind: Kind, deviceId: string | null, groupId: string | null,
  now: number, historyOnly: boolean) {
  const delivery: Delivery = {};
  if (!historyOnly) for (const s of items) {
    if (s.active && Date.parse(s.updatedAt) > now - lifetime && allowed(s.settings, kind, deviceId, groupId, now)) {
      delivery[s.id] = { generation: s.generation, count: 0, next: iso(now), status: "pending" };
    }
  }
  return { delivery, nextAttemptAt: Object.keys(delivery).length ? iso(now) : null };
}

export async function subscriptions(db: Firestore, method: string, input: unknown, now: number, test: boolean, uid?: string, owner?: string) {
  const own = (sub: { uid?: string }) => !uid || sub.uid === uid || !sub.uid && uid === owner;
  const subs = db.collection("subscriptions");
  // API の認証後に解除が確定した場合も、通知先を追加・再有効化させない。
  async function checkMember(tx: Transaction) {
    if (!uid || !owner || uid === owner) return;
    const accounts = (await tx.get(personalRef(db, owner))).get("accounts") as { uid: string }[] | undefined;
    if (!accounts?.some(a => a.uid === uid)) throw new Refusal();
  }
  if (method === "GET" && !test) {
    const docs = await subs.where("active", "==", true).limit(5).get();
    return list.parse({ enabled: enabled(), items: docs.docs.filter(d => own(d.data())).map(d => {
      const { id, name, settings, updatedAt, generation } = d.data();
      return { id, name, settings, updatedAt, generation };
    }) });
  }
  if (method !== "POST") throw new Refusal(405);
  if (test) {
    const { id } = targetDevice.parse(input);
    const key = hash(randomUUID());
    await db.runTransaction(async tx => {
      await checkMember(tx);
      const sub = (await tx.get(subs.doc(id))).data() as Subscription;
      if (!enabled() || !sub?.active || !own(sub) || Date.parse(sub.updatedAt) <= now - lifetime) throw new Refusal(409);
      tx.create(db.collection("notices").doc(key), {
        kind: "test", signal: null, slotId: null, deviceId: null, occurredAt: iso(now), createdAt: iso(now),
        readAt: null, expiresAt: iso(now + 14 * 86400000), historyOnly: false,
        ...targets([sub], "test", null, null, now, false),
      });
    });
    return { ok: true };
  }
  const data = subscribe.parse(input);
  const ref = subs.doc(data.id);
  return db.runTransaction(async tx => {
    await checkMember(tx);
    const current = (await tx.get(ref)).data() as Subscription | undefined;
    if (current && !own(current)) throw new Refusal();
    if (data.action === "disable") {
      if (current?.active) tx.set(ref, { active: false, disabledAt: iso(now) });
      return { ok: true };
    }
    if (data.action === "settings") {
      if (!current?.active) throw new Refusal(409);
      tx.update(ref, { name: data.name, settings: data.settings });
      return { ok: true };
    }
    const all = (await tx.get(subs.where("active", "==", true).limit(5))).docs;
    if (all.some(d => d.id !== data.id && d.get("fid") === data.fid)) throw new Refusal(409);
    if (data.action === "enable") {
      if (current || all.length >= 5) throw new Refusal(409);
      tx.create(ref, { ...(uid && { uid }), active: true, name: data.name, fid: data.fid, id: data.id,
        generation: 1, settings: defaults, updatedAt: iso(now) });
      return { generation: 1 };
    }
    if (!current?.active || current.generation !== data.generation || Date.parse(current.updatedAt) <= now - lifetime) {
      throw new Refusal(409);
    }
    const generation = current.generation + Number(current.fid !== data.fid);
    tx.update(ref, { generation, updatedAt: iso(now), fid: data.fid });
    return { generation };
  });
}
