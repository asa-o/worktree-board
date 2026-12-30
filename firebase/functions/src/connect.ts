import { randomBytes } from "node:crypto";
import type { DecodedIdToken } from "firebase-admin/auth";
import type { Firestore } from "firebase-admin/firestore";
import { invitation } from "../../../src/cloud-contract/connect.ts";
import { hash, Refusal, type Stored } from "./core.ts";
import { personalRef } from "./viewers.ts";
import { permitted } from "./personal.ts";

// PC から渡された照合値だけを保存。ここでは送信を許可しない。
export async function approve(db: Firestore, owner: string, token: DecodedIdToken, input: unknown, now: number) {
  const value = invitation.parse(input);
  if (value.expires <= now || value.expires > now + 305000) throw new Refusal(410);
  await db.runTransaction(async tx => {
    const policy = (await tx.get(personalRef(db, owner))).data();
    if (!policy || !permitted(owner, token, policy as Parameters<typeof permitted>[2])) throw new Refusal();
    const pc = (await tx.get(db.doc("devices/" + value.deviceId))).data();
    if (pc && (!pc.active || pc.digest !== value.digest || pc.personalOwner)) throw new Refusal(409);
    const ref = db.doc("connections/" + value.ticket);
    const old = (await tx.get(ref)).data();
    const member = token.uid === owner ? null : policy.accounts.find((a: { uid: string }) => a.uid === token.uid).id;
    if (old) {
      if (old.used || old.owner !== owner || old.uid !== token.uid || old.member !== member ||
          old.deviceId !== value.deviceId || old.digest !== value.digest || old.expires !== value.expires) throw new Refusal(409);
    } else tx.create(ref, { ...value, owner, uid: token.uid, member });
  });
  return { ticket: value.ticket };
}

export async function connect(db: Firestore, owner: string, bearer: string, input: unknown, now: number) {
  const value = invitation.parse(input);
  if (!/^[\w-]{43}$/.test(bearer) || hash(bearer) !== value.digest) throw new Refusal(401);
  return db.runTransaction(async tx => {
    const ref = db.doc("connections/" + value.ticket);
    const request = (await tx.get(ref)).data();
    const settings = personalRef(db, owner);
    const policy = (await tx.get(settings)).data();
    if (!request || request.owner !== owner || request.digest !== value.digest || request.deviceId !== value.deviceId ||
        request.expires !== value.expires || request.scope !== value.scope || !policy ||
        request.uid !== owner && !policy.accounts.some((a: { uid: string; id: string }) =>
          a.uid === request.uid && a.id === request.member)) throw new Refusal();
    const device = db.doc("devices/" + value.deviceId);
    const pc = (await tx.get(device)).data() as Stored | undefined;
    if (pc && (!pc.active || pc.digest !== value.digest)) throw new Refusal();
    // 確定応答を失った PC には同じ結果だけを返す。別の申請で再登録しない。
    if (request.used) {
      if (pc?.personalOwner !== owner || pc.uid && pc.uid !== request.uid || !policy.matchKey) throw new Refusal();
      return { matchKey: policy.matchKey };
    }
    if (request.expires <= now) throw new Refusal(410);
    if (pc?.personalOwner) throw new Refusal(409);
    const all = (await tx.get(db.collection("devices").where("active", "==", true).limit(5))).docs;
    if (!pc && all.length >= 5) throw new Refusal(409);
    const matchKey = policy.matchKey ?? randomBytes(32).toString("base64url");
    if (!policy.matchKey) tx.update(settings, { matchKey });
    const grant = { personalOwner: owner, scope: value.scope };
    if (pc) tx.update(device, grant); // 旧登録のアカウントは推定しない。
    else {
      let n = 1;
      while (all.some(d => d.get("name") === "PC " + n)) n++;
      tx.create(device, { ...grant, uid: request.uid, active: true, name: "PC " + n,
        deviceId: value.deviceId, digest: value.digest, seq: 0, lastSeen: null, slots: {} });
    }
    tx.update(ref, { used: true });
    return { matchKey };
  });
}
