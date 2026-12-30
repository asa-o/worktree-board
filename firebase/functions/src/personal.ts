import { type Extension, standard } from "../../../src/cloud-contract/automatic.ts";
import { randomUUID } from "node:crypto";
import { getAuth, type DecodedIdToken } from "firebase-admin/auth";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { z } from "zod";
import { action, confirmed, migration, personalInfo } from "../../../src/cloud-contract/personal.ts";
import { id } from "../../../src/cloud-contract/sync.ts";
import { viewerEmail, viewerLimit } from "../../../src/cloud-contract/viewers.ts";
import { authenticate, hash, iso, Refusal, type Stored } from "./core.ts";
import { manage } from "./management.ts";
import { retire } from "./owner.ts";
import { entries, permissions, personalRef } from "./viewers.ts";

type Member = { id: string; uid: string; email: string };
type Personal = { extra?: Extension[]; accounts: Member[] };
export function permitted(owner: string, token: DecodedIdToken, data?: Personal) {
  return token.firebase.sign_in_provider === "google.com" &&
    (owner === token.uid || !!data?.accounts.some(a => a.uid === token.uid));
}
export async function info(db: Firestore, owner: string, token: DecodedIdToken, data?: Personal) {
  const legacy = data ? [] : entries((await permissions(db, owner).get()).data())
    .map(({ id, email, uid }) => ({ id, email, linked: uid !== null }));
  const names = async (collection: string) => (await db.collection(collection).where("active", "==", true).limit(5).get())
    .docs.map(d => ({ name: d.get("name"), uid: d.get("uid") }));
  const [pcs, subs] = await Promise.all([names("devices"), names("subscriptions")]);
  return personalInfo.parse({ extra: data?.extra ?? [], personal: !!data, owner: token.uid === owner, legacy,
    accounts: (data?.accounts ?? []).map(({ id, email, uid }) => ({ id, email,
      devices: pcs.filter(p => p.uid === uid).map(p => p.name),
      notifications: subs.filter(s => s.uid === uid).map(s => s.name) })),
    unknown: [...pcs, ...subs].filter(p => !p.uid).map(p => p.name) });
}

export async function migrate(db: Firestore, owner: string, input: unknown) {
  const { remove } = migration.parse(input);
  const ref = personalRef(db, owner);
  await db.runTransaction(async tx => {
    if ((await tx.get(ref)).exists) throw new Refusal(409);
    const old = permissions(db, owner);
    const list = entries((await tx.get(old)).data());
    if (list.length !== remove.length || list.some(v => !remove.includes(v.id))) throw new Refusal(409);
    tx.set(old, { entries: [] });
    tx.create(ref, { accounts: [] });
    tx.delete(db.doc("management/current"));
  });
  return { ok: true };
}

const pending = (db: Firestore, uid: string) => db.doc("management/action-" + hash(uid));
async function member(db: Firestore, tx: Transaction, owner: string, token: DecodedIdToken) {
  const data = (await tx.get(personalRef(db, owner))).data() as Personal | undefined;
  if (!data || !permitted(owner, token, data)) throw new Refusal();
  return data;
}

// 対象と操作はサーバー内に保持。登録 PC に渡すのは一度限りの照会番号だけ。
export async function begin(db: Firestore, owner: string, token: DecodedIdToken, input: unknown, now: number) {
  const change = action.parse(input);
  const ticket = randomUUID();
  await db.runTransaction(async tx => {
    await member(db, tx, owner, token);
    tx.set(pending(db, token.uid), { ticket, change, owner, auth: token.auth_time, issued: now, until: now + 120000 });
  });
  return { ticket };
}

export async function prove(db: Firestore, owner: string, bearer: string, input: unknown, now: number) {
  const { ticket, deviceId } = z.strictObject({ ticket: id, deviceId: id }).parse(input);
  await db.runTransaction(async tx => {
    const pc = (await tx.get(db.doc("devices/" + deviceId))).data() as Stored;
    authenticate(pc, bearer, { deviceId });
    if (pc.personalOwner !== owner) throw new Refusal();
    const request = (await tx.get(db.collection("management").where("ticket", "==", ticket).limit(1))).docs[0];
    if (!request || request.get("owner") !== owner || request.get("pc") || !(request.get("until") > now)) throw new Refusal();
    tx.update(request.ref, { pc: deviceId });
  });
  return { ok: true };
}
export async function finish(db: Firestore, owner: string, token: DecodedIdToken, input: unknown, now: number, recovery?: string) {
  const value = confirmed.parse(input);
  const extra = value.token ? await getAuth().verifyIdToken(value.token, true).catch(() => { throw new Refusal(401); }) : null;
  if (recovery) {
    if (token.uid !== owner) throw new Refusal();
    await manage(db, owner, token.auth_time, recovery, now);
  }
  await db.runTransaction(async tx => {
    const data = await member(db, tx, owner, token);
    const ref = pending(db, token.uid);
    const p = (await tx.get(ref)).data();
    if (!p || p.ticket !== value.ticket || p.owner !== owner || p.auth !== token.auth_time || !(p.until > now)) throw new Refusal();
    const change = action.parse(p.change);
    if (!recovery) {
      if (!p.pc) throw new Refusal();
      const pc = (await tx.get(db.doc("devices/" + p.pc))).data();
      if (!pc?.active || pc.personalOwner !== owner) throw new Refusal();
    } else if (!["remove", "disable"].includes(change.kind)) throw new Refusal();
    const settings = personalRef(db, owner);
    if (change.kind === "extend") {
      const extra = [...new Set([...(data.extra ?? []), change.field])];
      const pcs = await tx.get(db.collection("devices").where("active", "==", true).limit(5));
      const ids = pcs.docs.flatMap(d => Object.keys(d.get("slots")));
      const automatic = new Set(ids.length ? (await tx.getAll(...ids.map(id => db.doc("grants/" + id))))
        .filter(d => d.get("automatic") === true).map(d => d.id) : []);
      for (const d of pcs.docs) {
        if (d.get("personalOwner") !== owner) continue;
        const slots: Stored["slots"] = d.get("slots");
        for (const [id, slot] of Object.entries(slots)) if (automatic.has(id)) {
          const grant = standard(id, extra);
          slot.fields = grant.fields;
          tx.set(db.doc("viewGrants/" + id), grant);
        }
        tx.update(d.ref, { slots });
      }
      tx.update(settings, { extra });
    } else if (change.kind === "add") {
      if (!extra || extra.uid === owner || extra.uid === token.uid || extra.firebase.sign_in_provider !== "google.com" ||
          !extra.email_verified || !(extra.auth_time * 1000 >= p.issued - 5000 && extra.auth_time * 1000 <= now + 5000)) throw new Refusal();
      const email = viewerEmail.parse(extra.email);
      if (data.accounts.length >= viewerLimit || data.accounts.some(a => a.uid === extra.uid || a.email === email)) throw new Refusal(409);
      data.accounts.push({ id: randomUUID(), email, uid: extra.uid });
      tx.update(settings, { accounts: data.accounts });
    } else if (change.kind === "remove") {
      const account = data.accounts.find(a => a.id === change.id);
      if (!account || account.uid === owner) throw new Refusal(409);
      const related = await Promise.all(["devices", "subscriptions"].map(c =>
        tx.get(db.collection(c).where("active", "==", true).limit(5))));
      for (const list of related) for (const doc of list.docs) {
        if (doc.get("uid") === account.uid) tx.update(doc.ref, { active: false, disabledAt: iso(now) });
      }
      tx.update(settings, { accounts: data.accounts.filter(a => a.id !== change.id) });
    } else {
      const device = db.doc("devices/" + change.deviceId);
      const pc = (await tx.get(device)).data() as Stored;
      if (!pc?.active) throw new Refusal(409);
      if (change.kind === "link") {
        const slot = pc.slots[change.slotId];
        if (!slot) throw new Refusal();
        const display = db.doc("slotDisplays/" + change.slotId);
        if (change.group === "reset") tx.delete(display);
        else if (change.group === "separate") {
          const groupId = randomUUID();
          const original = (await tx.get(db.doc("groups/" + slot.groupId))).get("name");
          tx.create(db.doc("groups/" + groupId), { groupId, name: [...original].slice(0, 24).join("") + "（" + [...pc.name].slice(0, 10).join("") + "）" });
          tx.set(display, { groupId });
        } else {
          if (!(await tx.get(db.doc("groups/" + change.group))).exists) throw new Refusal();
          tx.set(display, { groupId: change.group });
        }
      } else if (change.kind === "rename") tx.update(device, { name: change.name });
      else if (change.kind === "disable") tx.update(device, { active: false, disabledAt: iso(now) });
      else retire(db, tx, pc, undefined, iso(now));
    }
    tx.delete(ref);
  });
  return { ok: true };
}
