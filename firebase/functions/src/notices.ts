import { FieldPath, type DocumentData, type Firestore } from "firebase-admin/firestore";
import { notice, noticeQuery, page, read, type Notice } from "../../../src/cloud-contract/notices.ts";
import { hash, iso, Refusal, type Stored } from "./core.ts";
import { recipients, targets } from "./subscriptions.ts";

export const expiry = (now: number) => iso(now + 14 * 86400000);
function available(data: DocumentData, devices: Stored[], now: number) {
  if (data.expiresAt <= iso(now)) return false;
  if (data.kind === "test") return true;
  const pc = devices.find(d => d.deviceId === data.deviceId);
  return !!pc?.active && (!data.slotId || !!pc.slots[data.slotId]);
}

export async function unread(db: Firestore, devices: Stored[], now: number, deleting: boolean) {
  if (!deleting) {
    const active = db.collection("notices").where("readAt", "==", null)
      .where("createdAt", ">", iso(now - 14 * 86400000)).orderBy("createdAt", "desc");
    return (await active.count().get()).data().count;
  }
  // 仮の解除中・期限切れを数えない。小さい投影だけをページ単位で取得する。
  const query = db.collection("notices").where("readAt", "==", null).where("createdAt", ">", iso(now - 14 * 86400000))
    .orderBy("createdAt", "desc").select("deviceId", "slotId", "expiresAt", "kind", "createdAt").limit(200);
  let count = 0;
  let block = await query.get();
  while (true) {
    for (const d of block.docs) if (available(d.data(), devices, now)) count++;
    if (block.size < 200) return count;
    block = await query.startAfter(block.docs.at(-1)!).get();
  }
}

export async function history(db: Firestore, input: unknown, now: number) {
  const q = noticeQuery.parse(input);
  const devices = (await db.collection("devices").where("active", "==", true).get()).docs.map(d => d.data() as Stored);
  const items: Notice[] = [];
  const add = (id: string, data?: DocumentData) => {
    if (!data || !available(data, devices, now)) return;
    const { deviceId, slotId, signal, createdAt, readAt, historyOnly } = data;
    items.push(notice.parse({ id, deviceId, slotId, signal, createdAt, readAt, historyOnly,
      kind: signal?.kind ?? data.kind, occurredAt: signal?.occurredAt ?? data.occurredAt }));
  };
  const collection = db.collection("notices");
  let next = null;
  if (q.id) add(q.id, (await collection.doc(q.id).get()).data());
  else {
    const base = q.unread ? collection.where("readAt", "==", null) : collection;
    const sorted = base.where("createdAt", ">", iso(now - 14 * 86400000))
      .orderBy("createdAt", "desc").orderBy(FieldPath.documentId(), "desc");
    let query = q.cursor ? sorted.startAfter(q.before, q.cursor) : sorted;
    for (let i = 0; i < 5; ++i) {
      const docs = await query.limit(21).get();
      for (const d of docs.docs) {
        if (items.length === 20) break;
        add(d.id, d.data());
        next = { before: d.get("createdAt"), cursor: d.id };
      }
      if (docs.size < 21) { next = null; break; }
      if (items.length === 20) break;
      query = sorted.startAfter(docs.docs.at(-1)!);
    }
  }
  return page.parse({ items, next });
}

export async function markRead(db: Firestore, input: unknown, now: number) {
  const { id } = read.parse(input);
  const ref = db.collection("notices").doc(id);
  await db.runTransaction(async tx => {
    const data = (await tx.get(ref)).data();
    if (!data) throw new Refusal(404);
    const pc = data.deviceId && (await tx.get(db.collection("devices").doc(data.deviceId))).data();
    if (!available(data, pc ? [pc] : [], now)) throw new Refusal(404);
    if (!data.readAt) tx.update(ref, { readAt: iso(now) });
  });
  return { ok: true };
}

export async function offline(db: Firestore, now: number) {
  const due = await db.collection("devices").where("offlineAt", "<=", iso(now)).limit(5).get();
  for (const d of due.docs) await db.runTransaction(async tx => {
    const pc = (await tx.get(d.ref)).data() as Stored;
    if (!pc?.active || !pc.lastSeen || !pc.offlineAt || pc.seq !== d.get("seq") || pc.offlineAt > iso(now)) return;
    const key = hash([d.id, pc.seq, pc.lastSeen].join("/"));
    const historyOnly = now - Date.parse(pc.offlineAt) >= 600000;
    const items = await recipients(db, tx);
    tx.create(db.collection("notices").doc(key), { deviceId: d.id, slotId: null, kind: "offline", signal: null,
      createdAt: iso(now), readAt: null, occurredAt: pc.offlineAt, expiresAt: expiry(now),
      historyOnly, ...targets(items, "offline", d.id, null, now, historyOnly) });
    tx.update(d.ref, { offlineAt: null });
  });
}
