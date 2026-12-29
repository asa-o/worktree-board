import { randomUUID } from "node:crypto";
import type { DocumentData, Firestore } from "firebase-admin/firestore";
import { getMessaging } from "firebase-admin/messaging";
import { allowed } from "../../../src/cloud-contract/push.ts";
import { checkSignal, digest, type Signal } from "../../../src/cloud-contract/sync.ts";
import type { Snapshot } from "../../../src/cloud-contract/owner.ts";
import { iso, simulated, type Stored } from "./core.ts";
import { enabled, lifetime, type Delivery, type Subscription } from "./subscriptions.ts";
import { recorder, type Send } from "./transport.ts";

function deadline(n: DocumentData) {
  return Math.min(Date.parse(n.createdAt), Date.parse(n.signal?.occurredAt ?? n.occurredAt)) + 600000;
}
function next(delivery: Delivery) {
  return Object.values(delivery).flatMap(s => s.next ? [s.next] : []).sort()[0] ?? null;
}
function failure(error: unknown) {
  const e = error as { code?: string; status?: number; retryAfter?: number; response?: { headers?: Record<string, string> } };
  const code = e?.code ?? "";
  if (/installation-id-not-registered|registration-token-not-registered|invalid-registration-token/.test(code)) return "invalid";
  if (e?.status === 429 || (e?.status ?? 0) >= 500 || /quota|rate-exceeded|internal|unavailable|unknown|network|timeout/.test(code)) return "retry";
  return "failed";
}

export async function deliver(db: Firestore, id: string, send: Send, clock = Date.now, active = enabled) {
  if (!digest.safeParse(id).success) return;
  const ref = db.collection("notices").doc(id);
  const initial = (await ref.get()).data();
  if (!initial) return;
  for (const target of Object.keys(initial.delivery ?? {})) {
    const sub = db.collection("subscriptions").doc(target);
    const lease = randomUUID();
    // 取得を確定してから改めて送信条件を照合する。途中終了時は期限後に回収する。
    const claimed = await db.runTransaction(async tx => {
      const data = (await tx.get(ref)).data();
      const delivery = data?.delivery as Delivery | undefined;
      const attempt = delivery?.[target];
      const now = clock();
      if (!delivery || !attempt?.next || attempt.next > iso(now)) return false;
      Object.assign(attempt, { status: "leased", lease, next: iso(now + 60000) });
      tx.update(ref, { delivery, nextAttemptAt: next(delivery) });
      return true;
    });
    if (!claimed) continue;
    const job = await db.runTransaction(async tx => {
      const data = (await tx.get(ref)).data();
      const delivery = data?.delivery as Delivery;
      const attempt = delivery?.[target];
      if (!data || !attempt || attempt.lease !== lease) return;
      const dest = (await tx.get(sub)).data() as Subscription;
      const pc = data.deviceId ? (await tx.get(db.collection("devices").doc(data.deviceId))).data() as Stored : null;
      const slot = data.slotId && pc?.slots?.[data.slotId];
      const now = clock();
      const ttl = Math.floor((deadline(data) - now) / 1000);
      const key = data.slotId ?? data.deviceId ?? "test";
      const recent = (dest?.recent?.[key] ?? []).filter(t => t > now - 60000);
      const signal = data.signal as Signal | null;
      const type = signal?.kind ?? data.kind;
      let resolved = type === "offline" && (!pc || !!pc.offlineAt || !Object.keys(pc.slots).length ||
        !!pc.lastSeen && pc.lastSeen >= data.occurredAt);
      if (slot && signal && (signal.taskId || ["permission", "missing", "decision", "stalled"].includes(type))) {
        const current = (await tx.get(db.collection("snapshots").doc(data.slotId))).data() as Snapshot | undefined;
        resolved = !current || current.version !== slot.version || current.deviceId !== data.deviceId ||
          slot.health !== "ok" || slot.skew || !!checkSignal(signal, current.rows).historyOnly;
      }
      if (ttl <= 0 || !active() || data.readAt || data.historyOnly || !dest?.active ||
        dest.generation !== attempt.generation || Date.parse(dest.updatedAt) <= now - lifetime ||
        (data.deviceId && !pc?.active) || (data.slotId && !slot) || resolved ||
        !allowed(dest.settings, type, data.deviceId, slot?.groupId, now) || recent.length >= 3) {
        attempt.status = ttl <= 0 ? "expired" : "skipped";
        attempt.next = null;
        delete attempt.lease;
        tx.update(ref, { delivery, nextAttemptAt: next(delivery) });
        return;
      }
      const times = Object.fromEntries(Object.entries(dest.recent ?? {}).filter(([, v]) => v.some(t => t > now - 60000)));
      times[key] = [...recent, now];
      tx.update(sub, { recent: times });
      return { fid: dest.fid, data: { v: "1", id }, webpush: { headers: { TTL: String(Math.min(ttl, 600)) } } };
    });
    if (!job) continue;
    let outcome: "accepted" | "invalid" | "retry" | "failed" = "accepted";
    let retryAfter = 0;
    try { await send(job); }
    catch (e) {
      outcome = failure(e);
      const err = e as { retryAfter?: number; response?: { headers?: Record<string, string> } };
      const header = err?.response?.headers?.["retry-after"];
      retryAfter = Number(err?.retryAfter ?? header) * 1000 || (header ? Date.parse(header) - clock() : 0) || 0;
    }
    await db.runTransaction(async tx => {
      const data = (await tx.get(ref)).data();
      const delivery = data?.delivery as Delivery;
      const attempt = delivery?.[target];
      if (!data || !attempt || attempt.lease !== lease) return;
      const now = clock();
      const dest = (await tx.get(sub)).data() as Subscription;
      const same = dest?.active && dest.generation === attempt.generation;
      delete attempt.lease;
      attempt.count++;
      attempt.status = outcome;
      attempt.finishedAt = iso(now);
      attempt.next = null;
      if (same && outcome === "invalid") tx.set(sub, { active: false, disabledAt: iso(now) });
      if (same && outcome === "retry") {
        const wait = Math.max(retryAfter, Math.min(4, 2 ** (attempt.count - 1)) * 60000 + Math.random() * 5000);
        if (now + wait < deadline(data)) attempt.next = iso(now + wait);
        else attempt.status = "expired";
      }
      tx.update(ref, { delivery, nextAttemptAt: next(delivery) });
    });
  }
}

export async function dispatch(db: Firestore, id: string) {
  const send: Send = simulated() ? recorder(() => {}) : async message => { await getMessaging().send(message); };
  await deliver(db, id, send);
}

// 定期点検の権限では FCM を呼ばない。期限の来た処理を配信関数に渡す。
export async function retries(db: Firestore, now: number, deadline: number) {
  const expired = await db.collection("subscriptions").where("updatedAt", "<=", iso(now - lifetime)).limit(5).get();
  for (const doc of expired.docs) await db.runTransaction(async tx => {
    if ((await tx.get(doc.ref)).data()?.updatedAt <= iso(now - lifetime)) tx.set(doc.ref, { active: false, disabledAt: iso(now) });
  });
  const due = await db.collection("notices").where("nextAttemptAt", "<=", iso(now)).limit(12).get();
  for (const doc of due.docs) {
    if (Date.now() >= deadline) break;
    await db.runTransaction(async tx => {
      const latest = (await tx.get(doc.ref)).data();
      if (!latest?.nextAttemptAt || latest.nextAttemptAt > iso(now)) return;
      tx.update(doc.ref, { nextAttemptAt: iso(now + 60000) });
      tx.create(db.collection("retryJobs").doc(), { noticeId: doc.id, expiresAt: iso(now + 600000) });
    });
  }
  const old = await db.collection("retryJobs").where("expiresAt", "<=", iso(now)).limit(20).get();
  if (!old.empty) {
    const batch = db.batch();
    for (const d of old.docs) batch.delete(d.ref);
    await batch.commit();
  }
}
