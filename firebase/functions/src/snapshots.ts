import { z } from "zod";
import { slotQuery, snapshot } from "../../../src/cloud-contract/owner.ts";
import { database, iso, Refusal, type Stored } from "./core.ts";
import { retention } from "./ingest.ts";

export async function snapshots(query: unknown, now: number) {
  const { slots } = z.strictObject({ slots: z.string() }).parse(query);
  const ids = slotQuery.parse(slots.split(","));
  const db = database();
  return db.runTransaction(async tx => {
    const docs = await tx.getAll(...ids.map(id => db.collection("snapshots").doc(id)));
    const result = [];
    for (const d of docs) {
      if (!d.exists) continue;
      const item = snapshot.parse(d.data());
      const pc = (await tx.get(db.collection("devices").doc(item.deviceId))).data() as Stored;
      if (!pc?.active || pc.slots[d.id]?.version !== item.version) throw new Refusal();
      if (item.receivedAt > iso(now - retention)) result.push(item);
    }
    return result;
  }, { readOnly: true });
}
