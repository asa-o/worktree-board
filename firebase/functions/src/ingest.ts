import type { Wire as Packet } from "../../../src/cloud-contract/progress.ts";
import { permission } from "../../../src/cloud-contract/view.ts";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { snapshot, type Snapshot } from "../../../src/cloud-contract/owner.ts";
import { receipt, type Receipt, type Signal } from "../../../src/cloud-contract/sync.ts";
import { authenticate, authorize, hash, iso, Refusal, type Stored } from "./core.ts";
import { retire } from "./owner.ts";
import { recipients, targets } from "./subscriptions.ts";

export const day = 86400000;
export const retention = 30 * day;

async function recordSignals(db: Firestore, tx: Transaction, deviceId: string, slotId: string,
  signals: Signal[], now: number, suppress: boolean, groupId: string) {
  if (!signals.length) return;
  const refs = signals.map(s => db.collection("notices").doc(hash([deviceId, slotId, s.id].join("/"))));
  const previous = await tx.getAll(...refs);
  const items = await recipients(db, tx);
  signals.forEach((signal, i) => {
    if (previous[i]!.exists || Date.parse(signal.occurredAt) < now - day) return;
    const age = now - Date.parse(signal.occurredAt);
    const historyOnly = suppress || !!signal.historyOnly || age >= 600000 || age < -120000;
    tx.create(refs[i]!, { deviceId, slotId, signal, createdAt: iso(now), readAt: null,
      expiresAt: iso(now + 14 * day), historyOnly, ...targets(items, signal.kind, deviceId, groupId, now, historyOnly) });
  });
}

export async function ingestPacket(db: Firestore, p: Packet, secret: string, bytes: Buffer,
  clock = Date.now): Promise<Receipt> {
  const ref = db.collection("devices").doc(p.deviceId);
  const checksum = hash(bytes);
  return db.runTransaction(async tx => {
    const pc = (await tx.get(ref)).data() as Stored | undefined;
    authenticate(pc, secret, p);
    if (p.kind !== "retire") authorize(pc, p);
    if (p.seq <= pc.seq) {
      if (p.seq !== pc.seq || checksum !== pc.lastDigest) throw new Refusal(409);
      return receipt.parse({ acceptedSeq: p.seq, receivedAt: pc.lastSeen, duplicate: true });
    }
    const now = clock(), receivedAt = iso(now);
    const skew = Math.abs(Date.parse(p.capturedAt) - now) >= 120000;
    Object.assign(pc, { lastSeen: receivedAt, seq: p.seq, lastDigest: checksum, offlineAt: iso(now + 600000) });
    if (p.kind === "retire") {
      const grant = (await tx.get(db.collection("grants").doc(p.slotId))).data();
      if (grant?.deviceId !== p.deviceId) throw new Refusal();
      if (grant.active) retire(db, tx, pc, p.slotId, receivedAt);
    } else if (p.kind === "pulse") {
      for (const [key, health] of Object.entries(p.health)) {
        pc.slots[key]!.health = health;
        if (skew) pc.slots[key]!.skew = true;
      }
    } else {
      const slot = pc.slots[p.slotId]!;
      const grant = (await tx.get(db.doc("viewGrants/" + p.slotId))).data();
      if (p.v === 2) {
        if (!grant || p.details && !permission.parse(grant).options.includes("detail")) throw new Refusal();
      } else if (grant) throw new Refusal();
      const place = db.collection("snapshots").doc(p.slotId);
      const incomplete = p.quality === "partial";
      let rows = p.rows;
      if (incomplete && rows.length && slot.version) {
        const old = (await tx.get(place)).data() as Snapshot | undefined;
        const known = new Map(old?.rows.map(r => [r.placeId, r]));
        for (const row of rows) known.set(row.placeId, row);
        rows = [...known.values()];
      }
      // 最初の一覧には過去の事象を含めない。通知の参照は必ずこの枠に限定する。
      if (slot.version) await recordSignals(db, tx, p.deviceId, p.slotId, p.signals, now, skew || incomplete, slot.groupId);
      slot.health = incomplete ? "partial" : "ok";
      slot.skew = skew;
      if (!incomplete || rows.length) {
        if (rows.length > 200) throw new Refusal(413);
        const item = snapshot.parse({ slotId: p.slotId, deviceId: p.deviceId, groupId: slot.groupId,
          version: p.seq, receivedAt, capturedAt: p.capturedAt, quality: p.quality, rows });
        // 配列・マップの管理分も見込み、Firestore の上限より余裕を残す。
        if (Buffer.byteLength(JSON.stringify(item)) > 600 * 1024) throw new Refusal(413);
        tx.set(place, item);
        if (p.v === 2) {
          const ref = db.doc("viewDetails/" + p.slotId);
          if (p.details && !incomplete) tx.set(ref, { deviceId: pc.deviceId, version: p.seq, details: p.details });
          else tx.delete(ref);
        }
        slot.version = p.seq;
        if (!incomplete) slot.receivedAt = receivedAt;
      }
    }
    if (!Object.keys(pc.slots).length) pc.offlineAt = null;
    tx.set(ref, pc);
    return { acceptedSeq: p.seq, receivedAt, duplicate: false };
  });
}
