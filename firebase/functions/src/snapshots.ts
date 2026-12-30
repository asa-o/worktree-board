import { snapshot2, allowedText } from "../../../src/cloud-contract/progress.ts";
import { permission } from "../../../src/cloud-contract/view.ts";
import { z } from "zod";
import { slotQuery, snapshot } from "../../../src/cloud-contract/owner.ts";
import { database, iso, Refusal, type Stored } from "./core.ts";
import { retention } from "./ingest.ts";

export async function snapshots(query: unknown, now: number, v2 = false) {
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
      if (item.receivedAt <= iso(now - retention)) continue;
      if (item.rows.some(r => !allowedText(pc.slots[d.id]!.fields, r.text))) throw new Refusal();
      const grant = v2 && (await tx.get(db.doc("viewGrants/" + d.id))).data();
      if (grant && permission.parse(grant).options.includes("detail")) {
        const data = (await tx.get(db.doc("viewDetails/" + d.id))).data();
        const details = data?.version === item.version && data.deviceId === pc.deviceId ? data.details : null;
        result.push(snapshot2.parse({ ...item, details }));
      } else result.push(item);
    }
    return result;
  }, { readOnly: true });
}
