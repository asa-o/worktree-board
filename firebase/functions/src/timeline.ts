import type { Firestore, Transaction } from "firebase-admin/firestore";
import { type Permission, permission } from "../../../src/cloud-contract/view.ts";
import { allowedEvent, events, milestone, timelineQuery } from "../../../src/cloud-contract/progress.ts";
import { authenticate, hash, iso, Refusal, type Stored } from "./core.ts";
import { retention } from "./ingest.ts";
import { snapshot } from "../../../src/cloud-contract/owner.ts";

export async function access(db: Firestore, tx: Transaction, slotId: string, now: number, credentials?: { deviceId: string; secret: string }) {
  const [grantDoc, current] = await tx.getAll(db.doc("viewGrants/" + slotId), db.doc("snapshots/" + slotId));
  if (!grantDoc?.exists || !current?.exists) throw new Refusal();
  const grant: Permission = permission.parse(grantDoc.data());
  const saved = snapshot.parse(current.data());
  const pc = (await tx.get(db.doc("devices/" + saved.deviceId))).data() as Stored | undefined;
  if (credentials) authenticate(pc, credentials.secret, credentials);
  if (!pc?.active || pc.slots[slotId]?.version !== saved.version || saved.receivedAt <= iso(now - retention)) throw new Refusal();
  return { grant, saved, pc };
}

export async function receiveEvents(db: Firestore, body: unknown, secret: string, now: number) {
  const { slotId, deviceId, items } = events.parse(body);
  return db.runTransaction(async tx => {
    const { grant } = await access(db, tx, slotId, now, { deviceId, secret });
    const refs = items.map(item => db.doc("progressEvents/" + hash(slotId + item.id)));
    const existing = await tx.getAll(...refs);
    items.forEach((item, i) => {
      if (!allowedEvent(grant, item)) throw new Refusal();
      const digest = hash(JSON.stringify(item));
      if (existing[i]!.exists) {
        if (existing[i]!.get("digest") !== digest) throw new Refusal(409);
        return;
      }
      tx.create(refs[i]!, { deviceId, slotId, placeId: item.placeId, item, digest,
        order: item.order, expiresAt: iso(now + retention) });
    });
    return { accepted: items.map(i => i.id) };
  });
}

export async function readTimeline(db: Firestore, query: unknown, now: number) {
  const { slotId, placeId, cursor } = timelineQuery.parse(query);
  return db.runTransaction(async tx => {
    const { grant, saved } = await access(db, tx, slotId, now);
    if (!grant.options.includes("timeline") || !saved.rows.some(r => r.placeId === placeId)) throw new Refusal();
    let lookup = db.collection("progressEvents").where("slotId", "==", slotId)
      .where("placeId", "==", placeId).orderBy("order", "desc");
    if (cursor) {
      const last = await tx.get(db.doc("progressEvents/" + hash(slotId + cursor)));
      if (!last.exists || last.get("placeId") !== placeId || last.get("expiresAt") <= iso(now)) throw new Refusal(410);
      lookup = lookup.startAfter(last);
    }
    const list = await tx.get(lookup.limit(21));
    const items = list.docs.filter(d => d.get("expiresAt") > iso(now)).map(d => milestone.parse(d.get("item")));
    if (items.some(item => !allowedEvent(grant, item))) throw new Refusal();
    return { items: items.slice(0, 20), next: items.length > 20 ? items[19]!.id : null };
  }, { readOnly: true });
}
