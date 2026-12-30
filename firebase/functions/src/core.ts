import { createHash, timingSafeEqual } from "node:crypto";
import { getApps, initializeApp } from "firebase-admin/app";
import { getFirestore } from "firebase-admin/firestore";
import { demo } from "../../../src/cloud-contract/environment.ts";
import type { Device } from "../../../src/cloud-contract/owner.ts";
import type { Wire as Packet } from "../../../src/cloud-contract/progress.ts";

export class Refusal extends Error {
  status: number;
  constructor(status = 403) { super("拒否"); this.status = status; }
}
export const iso = (ms: number) => new Date(ms).toISOString();
export const hash = (value: string | Buffer) => createHash("sha256").update(value).digest("hex");
export const env = process.env;
export const simulated = () => env.FUNCTIONS_EMULATOR === "true" || env.GCLOUD_PROJECT?.startsWith("demo-");
export function database() {
  if (simulated() && (env.GCLOUD_PROJECT !== demo || env.FIRESTORE_EMULATOR_HOST !== "127.0.0.1:18080" ||
    env.FIREBASE_AUTH_EMULATOR_HOST !== "127.0.0.1:19099")) throw new Refusal();
  // Firestore トリガーが内部用の名前付きアプリを先に初期化する場合がある。
  if (!getApps().some(app => app.name === "[DEFAULT]")) initializeApp();
  return getFirestore();
}

export type Stored = Device & {
  uid?: string; personalOwner?: string;
  digest: string; seq: number; active: boolean; lastDigest?: string; offlineAt?: string | null;
};

export function authenticate(pc: Stored | undefined, secret: string, p: { deviceId: string }): asserts pc is Stored {
  if (!pc?.active || p.deviceId !== pc.deviceId || !/^[\w-]{43}$/.test(secret) ||
      !timingSafeEqual(Buffer.from(hash(secret)), Buffer.from(pc.digest))) throw new Refusal(401);
}

export function authorize(pc: Stored, p: Packet) {
  if (p.kind === "pulse") {
    if (Object.keys(p.health).some(k => !pc.slots[k])) throw new Refusal();
  } else {
    const slot = pc.slots[p.slotId];
    if (!slot || p.kind === "replace" && p.rows.some(r =>
      Object.keys(r.text ?? {}).some(k => !slot.fields.some(f => f === k)))) throw new Refusal();
  }
}
