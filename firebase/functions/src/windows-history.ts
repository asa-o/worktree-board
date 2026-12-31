import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Timestamp, type Firestore, type Transaction } from "firebase-admin/firestore";
import { id } from "../../../src/cloud-contract/sync.ts";
import { access } from "../../../src/cloud-contract/windows.ts";
import { graphRead, pageId, pageRequest, pageResult, permissionFor, type GraphRead } from "../../../src/cloud-contract/reader.ts";
import { permitted } from "../../../src/cloud-contract/graph.ts";
import { iso, Refusal } from "./core.ts";

// 呼び出し側で本人または登録 PC と照合済みの資格だけを渡す。
type User = { uid: string; email_verified: boolean; firebase: { sign_in_provider: string } };
type Device = { uid: string; pc: string; boardId: string; generation: number } &
  ({ firebase: { sign_in_provider: string } } | { verified: true });
type Pending = { requestId: string; key: string; expires: number };
type Stored = { id: string; version: string };
const active = (t: unknown, now: number) => t instanceof Timestamp && t.toMillis() > now;

export function historyBroker(db: Firestore, boardId: string, clock = Date.now) {
  const board = db.doc("boardsV3/" + id.parse(boardId));
  const member = (uid: string) => {
    if (!uid || uid.includes("/")) throw new Refusal();
    return board.collection("members").doc(uid);
  };

  async function inspect(tx: Transaction, q: GraphRead, now: number) {
    const view = board.collection("views").doc(q.slot);
    const [root, slot, saved] = await tx.getAll(board, board.collection("grants").doc(q.slot), view);
    if (!root || !slot || !saved) throw new Refusal();
    const g = slot.data(), v = saved.data();
    if (root.get("v") !== 3 || root.get("enabled") !== true || g?.enabled !== true || !v || v.v !== 3 ||
        !active(v.expiresAt, now) || v.version !== q.version || g.pc !== v.pc || g.epoch !== v.epoch ||
        g.generation !== v.generation || !q.version.startsWith(q.slot + "_" + v.epoch + "_snapshot_") ||
        q.placeId && !v.rows.some((row: { placeId: string }) => row.placeId === q.placeId)) throw new Refusal();
    const grant = access.parse({ boardId, slot: q.slot, pc: g.pc, generation: g.generation, epoch: g.epoch,
      fields: g.fields, options: g.options });
    if (!grant.options.includes(q.kind)) throw new Refusal();
    const pc = board.collection("machines").doc(grant.pc);
    const registration = (await tx.get(pc)).data();
    if (registration?.enabled !== true || registration.generation !== grant.generation) throw new Refusal();
    const owner = (await tx.get(member(registration.ownerUid))).data();
    if (owner?.enabled !== true || owner.role !== "owner" || !active(owner.expiresAt, now)) throw new Refusal();
    const cursors = view.collection("positions");
    let origin: string | undefined;
    if (q.cursor) {
      const position = (await tx.get(cursors.doc(q.cursor))).data();
      if (!position || !active(position.expiresAt, now) || position.version !== q.version ||
          position.placeId !== q.placeId || position.kind !== q.kind) throw new Refusal();
      origin = position.root;
    }
    return { view, pc, uid: registration.uid, grant, expiresAt: v.expiresAt as Timestamp, origin, cursors };
  }

  async function request(user: User, input: unknown) {
    const query = graphRead.parse(input);
    if (user.firebase.sign_in_provider !== "google.com" || user.email_verified !== true) throw new Refusal();
    return db.runTransaction(async tx => {
      const now = clock();
      const account = (await tx.get(member(user.uid))).data();
      if (!account?.enabled || !["owner", "viewer"].includes(account.role) || !active(account.expiresAt, now)) throw new Refusal();
      const { pc, grant, view, expiresAt } = await inspect(tx, query, now);
      const saved = (await tx.get(view.collection("pages").doc(pageId(query)))).data();
      if (saved?.version === query.version && active(saved.expiresAt, now)) return { status: "ready" } as const;
      const pulse = (await tx.get(board.collection("pulses").doc(grant.pc))).data();
      if (pulse?.generation !== grant.generation || !(pulse.receivedAt instanceof Timestamp) ||
          now - pulse.receivedAt.toMillis() >= 180000) return { status: "offline" } as const;
      const queue = pc.collection("queues").doc("history");
      const pending: Pending[] = ((await tx.get(queue)).data()?.pending ?? []).filter((p: Pending) => p.expires > now);
      const key = JSON.stringify(query);
      const known = pending.find(p => p.key === key);
      if (known) return { status: "pending", requestId: known.requestId } as const;
      if (pending.length >= 4) return { status: "busy" } as const;
      const requestId = randomUUID(), expires = Math.min(now + 90000, expiresAt.toMillis());
      tx.set(queue, { pending: [...pending, { requestId, key, expires }] });
      tx.create(pc.collection("requests").doc(requestId), {
        v: 3, pc: grant.pc, generation: grant.generation, epoch: grant.epoch, query, requestId,
        slot: query.slot, kind: query.kind, expiresAt: Timestamp.fromMillis(expires),
      });
      return { status: "pending", requestId } as const;
    });
  }

  async function validate(tx: Transaction, device: Device, requestId: string, now: number) {
    if (("firebase" in device ? device.firebase.sign_in_provider !== "custom" : !device.verified) ||
      device.boardId !== boardId) throw new Refusal();
    const pending = board.collection("machines").doc(id.parse(device.pc)).collection("requests").doc(id.parse(requestId));
    const data = (await tx.get(pending)).data();
    if (!data || !active(data.expiresAt, now) || data.generation !== device.generation || data.pc !== device.pc) throw new Refusal();
    const query = graphRead.parse(data.query);
    const scope = await inspect(tx, query, now);
    if (scope.uid !== device.uid || scope.grant.pc !== device.pc || scope.grant.generation !== device.generation ||
        scope.grant.epoch !== data.epoch) throw new Refusal();
    return { ...scope, query, pending, data };
  }

  async function claim(device: Device, requestId: string) {
    return db.runTransaction(async tx => {
      const now = clock();
      const { pending, data, query } = await validate(tx, device, requestId, now);
      if (data.job && Date.parse(data.job.until) > now) return null;
      const expires = data.expiresAt.toMillis();
      const job = pageRequest.parse({ v: 3, boardId, pc: device.pc, generation: device.generation, epoch: data.epoch,
        query, requestId, lease: randomUUID(), expiresAt: iso(expires), until: iso(Math.min(expires, now + 30000)) });
      tx.update(pending, { job });
      return job;
    });
  }

  async function finish(device: Device, ticket: unknown, result: unknown) {
    const job = pageRequest.parse(ticket), value = pageResult.parse(result);
    return db.runTransaction(async tx => {
      const now = clock();
      const { pc, grant, view, expiresAt, cursors, origin, pending, data, query } = await validate(tx, device, job.requestId, now);
      if (!isDeepStrictEqual(job, data.job) || Date.parse(job.until) <= now || origin && value.root !== origin ||
          !permitted(permissionFor(grant), { slotId: grant.slot, kind: query.kind }, value.page)) throw new Refusal();
      const queue = pc.collection("queues").doc("history");
      const index = view.collection("indexes").doc("pages");
      const [waiting, list] = await tx.getAll(queue, index);
      if (!waiting || !list) throw new Refusal();
      const remaining = (waiting.get("pending") as Pending[]).filter(p => p.requestId !== job.requestId && p.expires > now);
      const key = pageId(query);
      const stored = ((list.data()?.stored ?? []) as Stored[]).filter(p => p.id !== key);
      const { kind, placeId, cursor, version } = query;
      if (value.next) {
        const next = cursors.doc(value.next);
        const old = (await tx.get(next)).data();
        if (value.next === cursor || old && (old.from !== key || old.root !== value.root || old.version !== version)) throw new Refusal();
        tx.set(next, { root: value.root, from: key, version, placeId, kind, expiresAt });
      }
      const pages = view.collection("pages");
      stored.push({ id: key, version });
      while (stored.length > 20) tx.delete(pages.doc(stored.shift()!.id));
      tx.set(index, { stored });
      tx.set(pages.doc(key), { v: 3, pc: grant.pc, generation: grant.generation, epoch: grant.epoch, version,
        expiresAt, at: iso(now), kind, placeId, cursor, ...value });
      tx.set(queue, { pending: remaining });
      tx.delete(pending);
    });
  }
  return { request, claim, finish };
}
