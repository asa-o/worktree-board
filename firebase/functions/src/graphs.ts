import { randomUUID } from "node:crypto";
import type { Firestore, Transaction } from "firebase-admin/firestore";
import { z } from "zod";
import { graphPage, job, lookup, permitted, poll, query, roots, submission, type Query } from "../../../src/cloud-contract/graph.ts";
import { id } from "../../../src/cloud-contract/sync.ts";
import { connection } from "../../../src/cloud-contract/notices.ts";
import { access } from "./timeline.ts";
import { authenticate, hash, iso, Refusal, type Stored } from "./core.ts";
import { day, retention } from "./ingest.ts";

const source = (q: Query) => q.placeId ?? "project";
const pageKey = (q: Query, version: string, offset: number) => hash([q.slotId, source(q), version, offset].join("/"));
type Catalog = { project?: string; places: Record<string, string>; deviceId: string; slotId: string; expiresAt: string };
function versionOf(catalog: Catalog | undefined, q: Query, now: number) {
  return catalog && catalog.expiresAt > iso(now) ? q.placeId ? catalog.places[q.placeId] : catalog.project : undefined;
}

async function validate(db: Firestore, tx: Transaction, q: Query, now: number, credentials?: { deviceId: string; secret: string }) {
  const { grant, pc, saved } = await access(db, tx, q.slotId, now, credentials);
  if (!permitted(grant, q) || q.placeId && !saved.rows.some(r =>
    r.placeId === q.placeId && r.presence === "registered" && r.git.state !== "bare")) throw new Refusal();
  const doc = await tx.get(db.doc("graphRoots/" + q.slotId));
  const version = versionOf(doc.data() as Catalog | undefined, q, now);
  return { grant, pc, version };
}

export async function publish(db: Firestore, input: unknown, secret: string, now: number) {
  const data = roots.parse(input);
  return db.runTransaction(async tx => {
    const { grant, saved } = await access(db, tx, data.slotId, now, { deviceId: data.deviceId, secret });
    if (data.project && !grant.options.includes("projectGraph") || Object.keys(data.places).some(place =>
      !grant.options.includes("worktreeGraph") || !saved.rows.some(r => r.placeId === place &&
        r.presence === "registered" && r.git.state !== "bare"))) throw new Refusal();
    const ref = db.doc("graphRoots/" + data.slotId);
    // 同じ起点の再送でも、前回の先頭ページが未着・追い出し済みなら取り直す。
    const first = data.project && await tx.get(db.doc("graphPages/" + pageKey(
      { slotId: data.slotId, kind: "projectGraph" }, data.project, 0)));
    tx.set(ref, { ...data, expiresAt: iso(now + retention) });
    return { prefetch: !!first && (!first.exists || first.get("expiresAt") <= iso(now)) };
  });
}

type RequestRecord = {
  deviceId: string; slotId: string; target: Query; version: string; key: string; offset: number;
  deadline: string; expiresAt: string; active: boolean; lease?: string; available: string; digest?: string; error?: string;
};
const pending = (id: string, expires: string) => ({ status: "pending", id, expires });

async function cached(db: Firestore, tx: Transaction, key: string, q: Query, now: number,
  grant: Awaited<ReturnType<typeof validate>>["grant"]) {
  const doc = await tx.get(db.doc("graphPages/" + key));
  if (!doc.exists || doc.get("expiresAt") <= iso(now)) return;
  const page = graphPage.parse(doc.get("page"));
  if (!permitted(grant, q, page)) throw new Refusal();
  return { status: "ready", page, next: doc.get("next"), version: doc.get("version"), at: doc.get("at") };
}

// 認証済みの PC ごとに、消えた起点と旧版の依頼を取り除く。空きがある受付時は再読込を省く。
async function queue(db: Firestore, tx: Transaction, pc: Stored, now: number, enqueue: boolean) {
  const list = await tx.get(db.collection("graphRequests").where("deviceId", "==", pc.deviceId)
    .where("active", "==", true).where("deadline", ">", iso(now)).orderBy("deadline").limit(4));
  if (enqueue && list.size < 4) return list.docs;
  const stale = [], live = [];
  for (const doc of list.docs) {
    const r = doc.data() as RequestRecord;
    if (pc.slots[r.slotId] && r.target.slotId === r.slotId) {
      try {
        const current = await validate(db, tx, r.target, now);
        if (current.pc.deviceId === pc.deviceId && current.version === r.version) {
          live.push(doc);
          continue;
        }
      } catch (error) {
        // 個別の失効だけを除外する。認証失敗や DB 障害は握りつぶさない。
        if (!(error instanceof Refusal && error.status === 403)) throw error;
      }
    }
    stale.push(doc);
  }
  // Firestore のトランザクションでは全ての読み取りを先に終える。
  for (const doc of stale) tx.update(doc.ref, { active: false, error: "unavailable" });
  return live;
}

export async function readPage(db: Firestore, input: unknown, now: number, enqueue: boolean) {
  const q: Query = enqueue ? query.parse(input) : lookup.parse(input);
  return db.runTransaction(async tx => {
    const { grant, pc, version } = await validate(db, tx, q, now);
    const online = connection(pc.lastSeen, now) === "online";
    if (!version) return { status: online ? "waiting" : "offline" };
    let offset = 0;
    if (q.cursor) {
      const cursor = await tx.get(db.doc("graphCursors/" + q.cursor));
      if (!cursor.exists || cursor.get("expiresAt") <= iso(now)) return { status: "expired" };
      if (cursor.get("slotId") !== q.slotId || cursor.get("origin") !== source(q)) throw new Refusal();
      if (cursor.get("version") !== version) return { status: "changed" };
      offset = cursor.get("offset");
    }
    const key = pageKey(q, version, offset);
    if (!q.refresh) {
      const page = await cached(db, tx, key, q, now, grant);
      if (page) return page;
    }
    if (!online) return { status: "offline" };
    if (!enqueue) return { status: "missing" };
    const requests = db.collection("graphRequests");
    // 同じ PC のキューを直列化し、重複と4件の上限を同一トランザクションで判定する。
    const lock = db.doc("graphQueues/" + pc.deviceId);
    await tx.get(lock);
    const jobs = await queue(db, tx, pc, now, true);
    const same = jobs.find(j => j.get("key") === key);
    if (same) return pending(same.id, same.get("deadline"));
    if (jobs.length >= 4) throw new Refusal(429);
    const requestId = randomUUID(), deadline = iso(now + 90000);
    const record: RequestRecord = { deviceId: pc.deviceId, slotId: q.slotId, target: q, key, version,
      offset, deadline, active: true, available: iso(now), expiresAt: deadline };
    tx.set(lock, { expiresAt: deadline });
    tx.create(requests.doc(requestId), record);
    return pending(requestId, deadline);
  });
}

export async function checkRequest(db: Firestore, key: string, now: number) {
  const requestId = id.parse(key);
  return db.runTransaction(async tx => {
    const r = (await tx.get(db.doc("graphRequests/" + requestId))).data() as RequestRecord | undefined;
    if (!r || r.expiresAt <= iso(now)) return { status: "expired" };
    const { grant, version } = await validate(db, tx, r.target, now);
    if (version !== r.version) return { status: "changed" };
    if (r.active) return pending(requestId, r.deadline);
    return r.error ? { status: r.error } : await cached(db, tx, r.key, r.target, now, grant) ?? { status: "expired" };
  }, { readOnly: true });
}

export async function claim(db: Firestore, input: unknown, secret: string, now: number) {
  const { deviceId } = poll.parse(input);
  return db.runTransaction(async tx => {
    const pc = (await tx.get(db.doc("devices/" + deviceId))).data() as Stored | undefined;
    authenticate(pc, secret, { deviceId });
    for (const doc of await queue(db, tx, pc, now, false)) {
      const r = doc.data() as RequestRecord;
      if (r.available > iso(now)) continue;
      const lease = randomUUID(), until = iso(Math.min(now + 30000, Date.parse(r.deadline)));
      const { kind, placeId } = r.target;
      const value = job.parse({ slotId: r.slotId, version: r.version, kind, ...(placeId && { placeId }), offset: r.offset, requestId: doc.id, lease, until });
      tx.update(doc.ref, { lease, available: until });
      return { job: value };
    }
    return { job: null };
  });
}

export const firstPage = z.strictObject({ ...submission.shape, job: job.refine(j => j.kind === "projectGraph" && !j.offset) });
export async function storePage(db: Firestore, input: unknown, secret: string, now: number, automatic = false) {
  const data = submission.parse(input);
  if (automatic) firstPage.parse(input);
  const { deviceId, job: j, page, error } = data;
  const digest = hash(JSON.stringify(data));
  return db.runTransaction(async tx => {
    const { version, grant } = await validate(db, tx, j, now, { deviceId, secret });
    if (version !== j.version || !permitted(grant, j, page)) throw new Refusal(409);
    const ref = db.doc("graphRequests/" + j.requestId);
    const r = (await tx.get(ref)).data() as RequestRecord | undefined;
    const key = pageKey(j, version, j.offset);
    if (!automatic) {
      if (!r || r.deviceId !== deviceId || r.key !== key || r.lease !== j.lease || r.available !== j.until) throw new Refusal();
      if (!r.active) {
        if (r.digest !== digest || r.expiresAt <= iso(now)) throw new Refusal(409);
        return { accepted: true };
      }
      if (r.deadline <= iso(now) || r.available <= iso(now)) throw new Refusal(410);
    } else if (r || !page) throw new Refusal();
    if (page) {
      const pageRef = db.doc("graphPages/" + key);
      const already = await tx.get(pageRef);
      if (automatic && already.exists && already.get("expiresAt") > iso(now)) return { accepted: true };
      const pages = await tx.get(db.collection("graphPages").where("slotId", "==", j.slotId).select("at", "offset").limit(20));
      if (!already.exists && pages.size >= 20) {
        const oldest = pages.docs.sort((a, b) => Number(!a.get("offset")) - Number(!b.get("offset")) ||
          a.get("at").localeCompare(b.get("at")))[0]!;
        tx.delete(oldest.ref);
      }
      const expiresAt = iso(now + retention), next = page.more ? randomUUID() : null;
      const base = { deviceId, slotId: j.slotId, origin: source(j), version, expiresAt };
      if (next) tx.create(db.doc("graphCursors/" + next), { ...base, offset: j.offset + page.commits.length });
      tx.set(pageRef, { ...base, page, next, at: iso(now), offset: j.offset });
    }
    if (!automatic) tx.update(ref, { active: false, digest, expiresAt: iso(now + day), ...(error && { error }) });
    return { accepted: true };
  });
}
