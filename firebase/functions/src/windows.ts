import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { Timestamp, type Firestore } from "firebase-admin/firestore";
import { milestone, type Milestone } from "../../../src/cloud-contract/progress.ts";
import type { Row } from "../../../src/cloud-contract/sync.ts";
import { checkSignal, id } from "../../../src/cloud-contract/sync.ts";
import { access, decodeSnapshot, packetId } from "../../../src/cloud-contract/windows.ts";
import { hash } from "./core.ts";

const lifetime = 30 * 86400000;

// 一覧の通番を基準に観測できた変化だけを残す。未着や部分取得の間の変化は推測しない。
function change(before: Row | undefined, row: Row, gap: boolean): Milestone["kind"] | undefined {
  if (gap) return "gap";
  if (!before) return "initial";
  if (!isDeepStrictEqual(before.task, row.task) || before.text?.title !== row.text?.title) return "report";
  if (!isDeepStrictEqual(before.activity, row.activity) || before.missingReport !== row.missingReport) return "activity";
  if (!isDeepStrictEqual(before.git, row.git) || before.text?.branch !== row.text?.branch ||
      before.text?.target !== row.text?.target || before.presence !== row.presence) return "git";
}

// 起動元は受信箱の文書名だけを渡す。本文・登録・許可は確定トランザクションで読み直す。
// デプロイ用のエントリーからは公開しない。現在は隔離試験で呼び出す。
export async function commitSnapshot(db: Firestore, boardId: string, pc: string, packet: string, clock = Date.now) {
  if (!id.safeParse(boardId).success || !id.safeParse(pc).success ||
      !/^[0-9a-f-]{36}_[1-9][0-9]{0,15}_snapshot_[1-9][0-9]{0,15}$/.test(packet)) return "invalid";
  const board = db.doc("boardsV3/" + boardId);
  const machine = board.collection("machines").doc(pc);
  const inbox = machine.collection("inbox").doc(packet);
  const receipt = machine.collection("receipts").doc(packet);
  return db.runTransaction(async tx => {
    const [entry, result, root, device] = await Promise.all([
      tx.get(inbox), tx.get(receipt), tx.get(board), tx.get(machine),
    ]);
    const message = entry.data(), registration = device.data(), previous = result.data();
    if (!message) return previous?.status ?? "absent";
    if (!Buffer.isBuffer(message.body) || !id.safeParse(message.slot).success ||
        !Number.isSafeInteger(message.generation) || message.generation < 1 ||
        !Number.isSafeInteger(message.epoch) || message.epoch < 1 ||
        !Number.isSafeInteger(message.seq) || message.seq < 1 ||
        !(message.receivedAt instanceof Timestamp) || message.kind !== "snapshot" || message.v !== 3) {
      tx.delete(inbox);
      return "invalid";
    }
    const now = clock(), digest = hash(message.body);
    const { slot, generation, epoch } = message;
    const finish = (status: string) => {
      tx.set(receipt, { v: 3, generation, digest, status, expiresAt: Timestamp.fromMillis(now + lifetime) });
      tx.delete(inbox);
      return status;
    };
    if (previous) {
      tx.delete(inbox);
      return previous.digest === digest ? previous.status : "conflict";
    }
    if (root.data()?.enabled !== true || root.data()?.v !== 3 || registration?.enabled !== true
      || registration.generation !== generation || !registration.ownerUid
      || message.receivedAt.toMillis() <= now - lifetime) return finish("rejected");
    const view = board.collection("views").doc(slot);
    const cursor = machine.collection("cursors").doc(slot + "_" + epoch + "_snapshot");
    const [owner, grant, last, published] = await Promise.all([
      tx.get(board.collection("members").doc(registration.ownerUid)), tx.get(board.collection("grants").doc(slot)),
      tx.get(cursor), tx.get(view),
    ]);
    const member = owner.data(), permission = grant.data();
    if (member?.role !== "owner" || member.enabled !== true || !(member.expiresAt instanceof Timestamp)
      || member.expiresAt.toMillis() <= now || permission?.enabled !== true || permission.pc !== pc
      || permission.generation !== generation || permission.epoch !== epoch) return finish("rejected");
    const target = access.safeParse({ boardId, pc, generation, slot, epoch,
      fields: permission.fields, options: permission.options }).data;
    const value = target && decodeSnapshot(message.body, target);
    if (!value || packetId(value) !== packet || value.seq !== message.seq) return finish("rejected");
    const checkpoint = last.data();
    if (checkpoint && value.seq <= checkpoint.seq) {
      if (value.seq < checkpoint.seq) return finish("stale");
      return finish(checkpoint.digest === digest ? checkpoint.status : "conflict");
    }
    const old = published.data();
    const version = packet;
    const capturedAt = Date.parse(value.capturedAt);
    const receivedAt = message.receivedAt;
    const common = { v: 3, pc, generation, epoch, version, expiresAt: Timestamp.fromMillis(receivedAt.toMillis() + lifetime) };
    const partial = value.quality === "partial";
    const skew = Math.abs(receivedAt.toMillis() - capturedAt) >= 120000;
    const prior = old?.pc === pc && old.generation === generation && old.epoch === epoch &&
      old.expiresAt instanceof Timestamp && old.expiresAt.toMillis() > now ? old : undefined;
    // 初回は基準点だけを作る。枠と許可世代を含めた同じ候補は通番が進んでも一度だけ残す。
    let noticeHead = prior?.noticeHead && Date.parse(prior.noticeHead.expiresAt) > now ? prior.noticeHead : null;
    if (prior && checkpoint && value.signals?.length) {
      const feed = board.collection("feeds").doc("slot_" + slot).collection("notices");
      const refs = value.signals.map(s => feed.doc(hash([boardId, pc, generation, slot, epoch, s.id].join("/"))));
      const existing = await tx.getAll(...refs);
      const expires = receivedAt.toMillis() + 14 * 86400000;
      for (const [i, candidate] of value.signals.entries()) {
        if (existing[i]!.exists || expires <= now) continue;
        const ref = refs[i]!, signal = checkSignal(candidate, value.rows);
        const at = Date.parse(signal.occurredAt);
        const historyOnly = partial || skew || signal.source === "user" || !!signal.historyOnly ||
          at > capturedAt || at > now || now - at >= 600000;
        tx.create(ref, { ...common, slot, id: ref.id, signal, historyOnly, previous: noticeHead,
          createdAt: Timestamp.fromMillis(now), readAt: null, expiresAt: Timestamp.fromMillis(expires) });
        noticeHead = { id: ref.id, expiresAt: new Date(expires).toISOString() };
      }
    }
    if (!partial) {
      const heads: Record<string, { id: string; expiresAt: string }> = {};
      if (target.options.includes("timeline")) {
        const gap = (checkpoint?.seq ?? 0) + 1 !== value.seq || prior?.quality === "partial";
        for (const row of value.rows) {
          const link = prior?.heads?.[row.placeId];
          const previous = link && Date.parse(link.expiresAt) > now ? link : null;
          const before = previous && prior?.rows.find((r: Row) => r.placeId === row.placeId);
          const kind = change(before, row, gap);
          if (!kind) { heads[row.placeId] = previous; continue; }
          const item = milestone.parse({
            id: randomUUID(), kind, order: value.seq, at: value.capturedAt, placeId: row.placeId,
            ...(row.task && { task: row.task }), ...(row.text && { text: row.text }), activity: row.activity, git: row.git,
          });
          heads[row.placeId] = { id: item.id, expiresAt: common.expiresAt.toDate().toISOString() };
          tx.create(view.collection("events").doc(item.id), { ...common, item, previous });
        }
      }
      tx.set(view, { ...common, heads, quality: value.quality, rows: value.rows, capturedAt: value.capturedAt, receivedAt,
        skew, noticeHead });
      if (value.details) tx.set(view.collection("details").doc(version), { ...common, details: value.details });
    } else if (old?.pc === pc && old.generation === generation && old.epoch === epoch) {
      // 部分取得で成功時刻・表示版・保存期限を進めない。空の一覧で前回の結果を消さない。
      tx.update(view, { quality: "partial", attemptedAt: receivedAt, noticeHead });
    }
    const status = partial ? "partial" : "accepted";
    tx.set(cursor, { seq: value.seq, digest, status });
    return finish(status);
  });
}
