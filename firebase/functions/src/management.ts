import { randomBytes } from "node:crypto";
import type { Firestore } from "firebase-admin/firestore";
import { z } from "zod";
import { hash, Refusal } from "./core.ts";

const secret = () => randomBytes(32).toString("base64url");
const credential = z.string().regex(/^[\w-]{43}$/);
const lifetime = 300000;

// 発行は配備担当者の ADC からだけ行う。再発行で古いコードとセッションを無効化。
export async function issue(db: Firestore, uid: string, now: number) {
  if (!uid) throw new Refusal();
  const code = secret();
  await db.doc("management/current").set({ uid, code: hash(code), until: now + lifetime, attempts: 0 });
  return code;
}

export async function exchange(db: Firestore, uid: string, authTime: number, input: unknown, now: number) {
  const { code } = z.strictObject({ code: credential }).parse(input);
  const ref = db.doc("management/current");
  const token = secret();
  const expires = Math.min(now + lifetime, authTime * 1000 + lifetime);
  const accepted = await db.runTransaction(async tx => {
    const data = (await tx.get(ref)).data();
    if (!data?.code || data.uid !== uid || data.until <= now || data.attempts >= 5 || expires <= now) return false;
    if (data.code !== hash(code)) {
      tx.update(ref, { attempts: data.attempts + 1 });
      return false;
    }
    tx.set(ref, { uid, authTime, purpose: "manage", until: expires, session: hash(token) });
    return true;
  });
  if (!accepted) throw new Refusal();
  return { token, expires };
}

export async function manage(db: Firestore, uid: string, authTime: number, token: string | undefined, now: number) {
  if (!token || !credential.safeParse(token).success) throw new Refusal(428);
  const data = (await db.doc("management/current").get()).data();
  if (data?.purpose !== "manage" || data.uid !== uid || data.authTime !== authTime ||
      !(data.until > now) || data.session !== hash(token)) throw new Refusal(428);
}
