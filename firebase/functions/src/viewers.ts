import { randomUUID } from "node:crypto";
import { getAuth, type DecodedIdToken } from "firebase-admin/auth";
import type { Firestore } from "firebase-admin/firestore";
import { z } from "zod";
import { id } from "../../../src/cloud-contract/sync.ts";
import { editViewer, viewerEmail, viewerLimit } from "../../../src/cloud-contract/viewers.ts";
import { hash, Refusal } from "./core.ts";

// 管理者を変更しても以前の許可を引き継がない。メールアドレスを文書パスに含めない。
export const permissions = (db: Firestore, owner: string) => db.doc("management/viewers-" + hash(owner));
const stored = z.strictObject({
  entries: z.array(z.strictObject({ id, email: viewerEmail, uid: z.string().min(1).max(128).nullable() })).max(viewerLimit),
});
export function entries(data: unknown) {
  if (data === undefined) return [];
  const result = stored.safeParse(data);
  if (!result.success) throw new Refusal(503);
  return result.data.entries;
}

export const personalRef = (db: Firestore, owner: string) => db.doc("management/personal-" + hash(owner));

// 管理セッションを照合した要求だけを受け取る。応答に Firebase の UID は載せない。
export async function viewers(db: Firestore, owner: DecodedIdToken, method: string, body: unknown) {
  const ref = permissions(db, owner.uid);
  if (method !== "GET" && method !== "POST") throw new Refusal(405);
  const change = method === "POST" ? editViewer.parse(body) : undefined;
  const list = change ? await db.runTransaction(async tx => {
    if ((await tx.get(personalRef(db, owner.uid))).exists) throw new Refusal();
    const list = entries((await tx.get(ref)).data());
    if (change.action === "add") {
      if (!owner.email || change.email === owner.email.toLowerCase()) throw new Refusal(400);
      if (list.length >= viewerLimit || list.some(item => item.email === change.email)) throw new Refusal(409);
      list.push({ id: randomUUID(), email: change.email, uid: null });
    } else {
      // 削除後に同じメールを再登録しても古い画面からは取り消せない。
      const index = list.findIndex(item => item.id === change.id);
      if (index < 0) throw new Refusal(409);
      list.splice(index, 1);
    }
    tx.set(ref, { entries: list });
    return list;
  }) : entries((await ref.get()).data());
  return list.map(({ id, email, uid }) => ({ id, email, linked: uid !== null }));
}

export async function checkViewer(db: Firestore, owner: string, token: DecodedIdToken) {
  const email = viewerEmail.safeParse(token.email).data;
  if (!owner || !email || token.email_verified !== true || token.firebase.sign_in_provider !== "google.com") {
    throw new Refusal();
  }
  const ref = permissions(db, owner);
  const match = entries((await ref.get()).data()).find(item => item.email === email);
  if (!match) throw new Refusal();
  if (match.uid === token.uid) return;
  if (match.uid !== null) throw new Refusal();

  // 初回だけ現在の Google 登録情報も照合。削除や別 UID の先行確定と競合したら拒否。
  const account = await getAuth().getUser(token.uid);
  if (account.disabled || !account.emailVerified || account.email?.toLowerCase() !== email ||
      !account.providerData.some(p => p.providerId === "google.com" && p.email?.toLowerCase() === email)) throw new Refusal();
  await db.runTransaction(async tx => {
    const list = entries((await tx.get(ref)).data());
    const entry = list.find(item => item.id === match.id && item.email === email);
    if (!entry || entry.uid !== null && entry.uid !== token.uid) throw new Refusal();
    if (entry.uid === null) {
      entry.uid = token.uid;
      tx.set(ref, { entries: list });
    }
  });
}
