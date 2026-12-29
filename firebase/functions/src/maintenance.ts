import type { Firestore } from "firebase-admin/firestore";
import { iso, type Stored } from "./core.ts";
import { retention } from "./ingest.ts";

export async function cleanup(db: Firestore, now: number, deadline: number) {
  const due = iso(now);
  const jobs = await db.collection("cleanup").where("due", "<=", due).limit(5).get();
  for (const job of jobs.docs) {
    if (Date.now() >= deadline) return;
    const { deviceId, slotId } = job.data();
    const query = db.collection("notices").where(slotId ? "slotId" : "deviceId", "==", slotId ?? deviceId)
      .orderBy("createdAt", "desc").limit(40);
    await db.runTransaction(async tx => {
      const page = await tx.get(query);
      // 失効後は新規作成できない。空であることを再照合してから完了する。
      const others = await tx.get(db.collection("progressEvents").where(slotId ? "slotId" : "deviceId", "==", slotId ?? deviceId).limit(40));
      if (page.empty && others.empty) tx.delete(job.ref);
      for (const item of others.docs) tx.delete(item.ref);
      for (const item of page.docs) tx.delete(item.ref);
    });
  }
  if (Date.now() >= deadline) return;
  for (const name of ["notices", "progressEvents"]) {
  if (Date.now() >= deadline) return;
  const expired = await db.collection(name).where("expiresAt", "<=", due).limit(40).get();
  if (!expired.empty) {
    const batch = db.batch();
    for (const notice of expired.docs) batch.delete(notice.ref);
    await batch.commit();
  }
  }
  const cutoff = iso(now - retention);
  const stale = await db.collection("snapshots").where("receivedAt", "<=", cutoff).limit(8).get();
  for (const item of stale.docs) {
    if (Date.now() >= deadline) return;
    await db.runTransaction(async tx => {
      const saved = (await tx.get(item.ref)).data();
      if (!saved || saved.receivedAt > cutoff) return;
      const ref = db.collection("devices").doc(saved.deviceId);
      const pc = (await tx.get(ref)).data() as Stored;
      const slot = pc?.slots?.[item.id];
      if (slot && slot.version === saved.version) {
        Object.assign(slot, { version: 0, receivedAt: null, health: "pending" });
        tx.set(ref, pc);
      }
      tx.delete(db.doc("viewDetails/" + item.id));
      tx.delete(item.ref);
    });
  }
}
