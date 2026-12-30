import { randomUUID } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { autoProject, scopeRequest, scopeResult, standard } from "../../../src/cloud-contract/automatic.ts";
import { personalRef } from "./viewers.ts";
import { authenticate, Refusal, type Stored } from "./core.ts";

// 自身の自動登録枠と本人が追加した範囲だけを返す。手動枠は対象外。
export async function scope(db: Firestore, owner: string, bearer: string, input: unknown) {
  const value = scopeRequest.parse(input);
  return db.runTransaction(async tx => {
    const pc = (await tx.get(db.doc("devices/" + value.deviceId))).data() as Stored;
    authenticate(pc, bearer, value);
    const policy = (await tx.get(personalRef(db, owner))).data();
    if (!policy || pc.personalOwner !== owner) throw new Refusal();
    const ids = Object.keys(pc.slots);
    const grants = ids.length ? await tx.getAll(...ids.map(id => db.doc("grants/" + id))) : [];
    return scopeResult.parse({ extra: policy.extra ?? [], slots: grants.filter(g => g.get("automatic") === true).map(g => g.id) });
  });
}

export async function attach(db: Firestore, owner: string, bearer: string, input: unknown) {
  const value = autoProject.parse(input);
  const { deviceId, slotId, match, name, existing } = value;
  return db.runTransaction(async tx => {
    const device = db.doc("devices/" + deviceId);
    const pc = (await tx.get(device)).data() as Stored & { scope?: string };
    authenticate(pc, bearer, value);
    const policy = (await tx.get(personalRef(db, owner))).data();
    if (pc.personalOwner !== owner || pc.scope !== "standard-v1" || !policy) throw new Refusal();
    const grant = db.doc("grants/" + slotId);
    const previous = (await tx.get(grant)).data();
    const current = pc.slots[slotId];
    if (previous && (!previous.active || previous.deviceId !== deviceId || !current)) throw new Refusal();
    if (existing && !current) throw new Refusal();
    if (current && !existing) {
      if (!previous?.automatic || previous.match !== match) throw new Refusal(409);
      return { slot: (await tx.get(db.doc("viewGrants/" + slotId))).data() };
    }
    if (!current && Object.keys(pc.slots).length >= 16) throw new Refusal(409);
    const index = match && db.doc("matches/" + match);
    const found = index ? (await tx.get(index)).data() : undefined;
    const groupId = current?.groupId ?? found?.groupId ?? randomUUID();
    if (index && !found) tx.create(index, { groupId, manual: !!current });
    if (current) {
      // 後着の手動グループに表示だけを寄せる。枠・履歴の元の ID は変えない。
      if (index && found && !found.manual && !previous?.automatic) {
        if (found.groupId !== groupId) tx.set(db.doc("groupAliases/" + found.groupId), { groupId });
        tx.set(index, { groupId, manual: true });
      }
      return { slot: null };
    }
    if (!found) tx.create(db.doc("groups/" + groupId), { groupId, name });
    const slot = standard(slotId, policy.extra);
    pc.slots[slotId] = { groupId, fields: slot.fields, health: "pending", receivedAt: null, skew: false, version: 0 };
    tx.create(grant, { deviceId, active: true, automatic: true, match });
    tx.create(db.doc("viewGrants/" + slotId), slot);
    tx.update(device, { slots: pc.slots });
    return { slot };
  });
}
