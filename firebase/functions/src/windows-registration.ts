import { timingSafeEqual, randomUUID } from "node:crypto";
import { Timestamp, type Firestore, type Transaction } from "firebase-admin/firestore";
import { standard } from "../../../src/cloud-contract/automatic.ts";
import { id } from "../../../src/cloud-contract/sync.ts";
import { directory, type Listing } from "../../../src/cloud-contract/reader.ts";
import { adminInfo, links, proposal, registration, requestInfo, type Proof, type RegAction, type RequestInfo } from "../../../src/cloud-contract/windows-registration.ts";
import { viewerEmail, viewerLimit } from "../../../src/cloud-contract/viewers.ts";
import { hash, iso, Refusal } from "./core.ts";
import { commitSnapshot } from "./windows.ts";
import { historyBroker } from "./windows-history.ts";
import { decodeSnapshot, packetId, type Access } from "../../../src/cloud-contract/windows.ts";

export type Principal = { uid: string; auth_time: number; email?: string | undefined; email_verified?: boolean; firebase: { sign_in_provider: string } };
const valid = (time: unknown, now: number) => time instanceof Timestamp && time.toMillis() > now;
const same = (value: string, expected: unknown) => typeof expected === "string" && /^[0-9a-f]{64}$/.test(expected) &&
  timingSafeEqual(Buffer.from(hash(value)), Buffer.from(expected));

// 運用時に用意したボードだけを使う。利用者の UID と端末用の UID・秘密は兼用しない。
export async function register(db: Firestore, boardId: string, owner: string, user: Principal | null, action: RegAction,
  clock = Date.now) {
  if (!owner || owner.includes("/")) throw new Refusal();
  const root = db.doc("boardsV3/" + id.parse(boardId));
  const machine = (pc: string) => root.collection("machines").doc(pc);
  const members = root.collection("members");
  const member = members.doc(owner);
  const catalog = root.collection("directory").doc("current");
  const ticket = (key: string) => root.collection("registrations").doc(key);
  async function validate(tx: Transaction, proof: Proof, actor?: string) {
    const item = (await tx.get(machine(proof.pc))).data();
    if (!item || item.ownerUid !== owner || item.generation !== proof.generation ||
        !same(proof.secret, item.digest) || item.uid !== "win_" + proof.pc) throw new Refusal();
    if (actor && (item.accountUid ?? owner) !== actor) throw new Refusal();
    // 正しいログインと端末証明で失効を確認した場合だけ、端末側も登録を外せる。
    if (!item.enabled) throw new Refusal(actor ? 410 : 403);
    if (item.accountUid) {
      const a = (await tx.get(members.doc(item.accountUid))).data();
      if (a?.enabled !== true || a.role !== "viewer" || a.pc !== proof.pc || !valid(a.expiresAt, clock()))
        throw new Refusal();
    }
    return item;
  }
  async function base(tx: Transaction, now: number) {
    const [board, account] = await tx.getAll(root, member);
    const b = board?.data(), a = account?.data();
    if (b?.v !== 3 || !b.enabled || b.ownerUid !== owner || !a?.enabled || a.role !== "owner" ||
        !valid(a.expiresAt, now)) throw new Refusal();
    return { b, expiresAt: a.expiresAt as Timestamp };
  }
  if (action.op === "session" || action.op === "pulse" || action.op === "submit" ||
      action.op === "claim" || action.op === "answer") {
    const { proof } = action;
    const { device, packet } = await db.runTransaction(async tx => {
      await base(tx, clock());
      const current = await validate(tx, proof);
      if (action.op === "pulse") {
        tx.set(root.collection("pulses").doc(proof.pc), { generation: proof.generation, receivedAt: Timestamp.fromMillis(clock()) });
      }
      if (action.op === "submit") {
        const grant = (current.grants as Access[]).find(g => g.slot === action.slot);
        const body = Buffer.from(action.bytes, "base64");
        const snapshot = grant && decodeSnapshot(body, grant);
        if (!snapshot || snapshot.pc !== proof.pc || snapshot.boardId !== boardId) throw new Refusal();
        const { v, slot, generation, epoch, seq, kind } = snapshot;
        const packet = packetId(snapshot), pc = machine(proof.pc);
        const inbox = pc.collection("inbox").doc(packet);
        const [entry, receipt, permission] = await tx.getAll(inbox, pc.collection("receipts").doc(packet),
          root.collection("grants").doc(slot));
        const g = permission?.data();
        if (!g?.enabled || g.pc !== proof.pc || g.epoch !== epoch || g.generation !== generation) throw new Refusal();
        if (entry?.exists && hash(entry.get("body")) !== hash(body)) throw new Refusal(409);
        if (!entry?.exists && !receipt?.exists) tx.create(inbox, { v, slot, generation, epoch, seq, kind,
          body, receivedAt: Timestamp.fromMillis(clock()) });
        return { device: current, packet };
      }
      return { device: current, packet: null };
    });
    const { pc, generation } = proof;
    if (packet) {
      await commitSnapshot(db, boardId, pc, packet, clock);
      const receipt = (await machine(pc).collection("receipts").doc(packet).get()).data();
      if (!receipt) throw new Refusal(503);
      return { generation: receipt.generation, digest: receipt.digest, status: receipt.status };
    }
    if (action.op === "pulse") return { ok: true };
    const caller = { pc, generation, boardId, uid: device.uid, verified: true as const };
    if (action.op === "claim") {
      const queue = (await machine(pc).collection("queues").doc("history").get()).data();
      for (const pending of queue?.pending ?? []) {
        if (pending.expires <= clock()) continue;
        try {
          const job = await historyBroker(db, boardId, clock).claim(caller, pending.requestId);
          if (job) return job;
        } catch (error) { if (!(error instanceof Refusal)) throw error; }
      }
      return null;
    }
    if (action.op === "answer") {
      await historyBroker(db, boardId, clock).finish(caller, action.ticket, action.result);
      return { ok: true };
    }
    return registration.parse({ pc, generation, grants: device.grants, revision: device.revision });
  }
  if (action.op === "graph" && user?.email_verified) {
    return historyBroker(db, boardId, clock).request({ ...user, email_verified: true }, action.query);
  }
  if (!user || !user.uid || user.uid.includes("/") || user.email_verified !== true || user.firebase.sign_in_provider !== "google.com" ||
      !Number.isFinite(user.auth_time)) throw new Refusal();
  if (action.op === "graph") throw new Refusal();
  const remote = user.uid !== owner;
  const email = viewerEmail.safeParse(user.email).data;
  if (remote && (!email || action.op === "invite" || action.op === "unlink" || action.op === "approve")) throw new Refusal();
  return db.runTransaction(async tx => {
    const now = clock(), age = now - user.auth_time * 1000;
    // HTTPS 入口で失効を含め毎回検証する。継続ログインでも初回コード・他 PC の承認・
    // 端末証明と申請ごとの期限は省略しない。旧版の申請は従来の再認証条件を維持する。
    if (age < -5000 || age > 300000 && action.op === "begin" && action.keepDevice === undefined) throw new Refusal(428);
    const { b, expiresAt } = await base(tx, now);
    const accounts = links.parse(b.links ?? []).filter(a => "pc" in a || Date.parse(a.expiresAt) > now);
    const waiting: RequestInfo[] = (b.waiting ?? []).filter((v: RequestInfo) => Date.parse(v.expiresAt) > now &&
      (!v.email || accounts.some(a => !("pc" in a) && a.email === v.email)));
    if (action.op === "invite" || action.op === "unlink") {
      await validate(tx, action.proof, owner);
      if (b.first) throw new Refusal();
      if (action.op === "invite") {
        if (action.email === email || accounts.some(a => a.email === action.email)) throw new Refusal(409);
        if (accounts.length >= viewerLimit) throw new Refusal(429);
        accounts.push({ id: randomUUID(), email: action.email, expiresAt: iso(Math.min(now + 1800000, expiresAt.toMillis())) });
        tx.update(root, { links: accounts, waiting });
        return { ok: true };
      }
      // 確認中に申請枠が登録済みに変わった場合は、取り消しで登録を消さない。
      const link = accounts.find(a => a.id === action.id);
      if (!link || ("pc" in link ? link.pc : null) !== action.pc) throw new Refusal(409);
      if ("pc" in link) {
        const pc = machine(link.pc);
        const [current, index] = await tx.getAll(pc, catalog);
        const device = current?.data(), data = directory.parse(index?.data());
        if (!device?.enabled || device.ownerUid !== owner || !device.accountUid || device.accountUid === owner ||
            data.revision !== b.revision) throw new Refusal();
        const account = members.doc(device.accountUid);
        const access = (await tx.get(account)).data();
        if (access?.role !== "viewer" || access.pc !== link.pc) throw new Refusal();
        const revision = data.revision + 1;
        for (const slot of data.slots.filter(s => s.pc === link.pc)) {
          tx.update(root.collection("grants").doc(slot.slot), { enabled: false });
          tx.delete(root.collection("views").doc(slot.slot));
        }
        tx.delete(account);
        tx.update(pc, { enabled: false, revision, grants: [] });
        tx.set(catalog, { v: 3, revision, slots: data.slots.filter(s => s.pc !== link.pc) });
        tx.update(root, { revision });
      }
      tx.update(root, { links: accounts.filter(a => a.id !== link.id), waiting: waiting.filter(v => v.email !== link.email) });
      return { ok: true };
    }
    if (action.op === "info" && action.proof) await validate(tx, action.proof, user.uid);
    const link = remote ? accounts.find(a => a.email === email) : undefined;
    const account = remote ? (await tx.get(members.doc(user.uid))).data() : undefined;
    const paired = link && "pc" in link ? link.pc : undefined;
    // 既存の閲覧者や失効済みの会員を招待だけで昇格させない。
    if (remote) {
      if (b.first || !link) throw new Refusal();
      if (paired) {
        if (account?.role !== "viewer" || !account.enabled || account.pc !== paired || !valid(account.expiresAt, now))
          throw new Refusal();
      } else if (account) throw new Refusal();
    }
    if (action.op === "info") {
      if (remote) {
        if (!action.accounts || action.proof && action.proof.pc !== paired) throw new Refusal();
        return adminInfo.parse({ first: false, remoteEmail: email, matchKey: action.proof ? b.matchKey : null, pending: [] });
      }
      // 旧版には同じ所有者からの申請だけを返す。
      return adminInfo.parse({ first: b.first, matchKey: b.matchKey,
        pending: action.proof ? waiting.filter(v => action.accounts || !v.email) : [],
        ...(action.accounts && action.proof && { links: accounts }) });
    }
    const ref = ticket(action.ticket);
    const old = (await tx.get(ref)).data();
    if (action.op === "begin") {
      const p = action.plan;
      const existing = (await tx.get(machine(p.pc))).data();
      const editing = !!action.proof;
      if (remote && editing && paired !== p.pc) throw new Refusal();
      if (remote && !editing && (paired || !action.keepDevice || p.slots.length || p.text || p.history)) throw new Refusal();
      if (action.keepDevice === false && (!editing || p.slots.length)) throw new Refusal();
      if (old || editing !== !!existing || (!editing && !p.slots.length && !action.keepDevice) || action.proof && action.proof.pc !== p.pc)
        throw new Refusal();
      if (action.proof) {
        const device = await validate(tx, action.proof, user.uid);
        if (device.digest !== p.digest) throw new Refusal();
      }
      if (b.first && (!action.code || !same(action.code, b.bootstrap))) throw new Refusal();
      if (!b.first && action.code) throw new Refusal();
      const needsApproval = !b.first && !editing;
      // 別アカウントでの再申請は同じ受付分を置き換え、他の PC の申請枠を使い切らない。
      const queue = link ? waiting.filter(v => v.email !== link.email) : waiting;
      if (needsApproval && queue.length >= 20) throw new Refusal(429);
      const expires = Math.min(now + (needsApproval || b.first ? 300000 : 120000),
        link ? Date.parse(link.expiresAt) : Infinity);
      const summary = requestInfo.parse({ ticket: action.ticket, name: p.name, text: p.text, history: p.history,
        projects: p.slots.map(s => s.project), expiresAt: iso(expires), ...(link && needsApproval && { email: link.email }) });
      tx.create(ref, { plan: p, summary, first: b.first, revision: existing?.revision ?? 0, keepDevice: !!action.keepDevice,
        ...(link && { accountUid: user.uid, linkId: link.id }),
        approved: !needsApproval, expiresAt: Timestamp.fromMillis(expires) });
      if (needsApproval) tx.update(root, { waiting: [...queue, summary] });
      return { ...summary, approved: !needsApproval };
    }
    if (!old) throw new Refusal();
    const p = proposal.parse(old.plan);
    if (action.op === "finish" && ((old.accountUid ?? owner) !== user.uid || old.linkId !== link?.id ||
        paired && paired !== p.pc)) throw new Refusal();
    if (action.op === "finish" && (p.pc !== action.proof.pc || action.proof.generation !== 1 ||
        !same(action.proof.secret, p.digest))) throw new Refusal();
    if (old.used) {
      if (action.op !== "finish") throw new Refusal();
      const device = (await tx.get(machine(p.pc))).data();
      if (!device || device.lastTicket !== action.ticket) throw new Refusal();
      return registration.parse(old.result);
    }
    if (!valid(old.expiresAt, now) || b.first !== old.first) throw new Refusal();
    if (action.op === "approve") {
      if (old.approved || action.proof.pc === p.pc || !waiting.some(v => v.ticket === action.ticket) ||
          action.email !== old.summary.email || old.linkId && !accounts.some(a =>
            a.id === old.linkId && !("pc" in a) && a.email === action.email)) throw new Refusal();
      await validate(tx, action.proof, owner);
      tx.update(ref, { approved: true, by: action.proof.pc, expiresAt: Timestamp.fromMillis(
        Math.min(now + 120000, old.expiresAt.toMillis())) });
      tx.update(root, { waiting: waiting.filter(v => v.ticket !== action.ticket) });
      return { ok: true };
    }
    if (!old.approved) throw new Refusal(409);
    if (old.by) {
      const approving = (await tx.get(machine(old.by))).data();
      if (!approving?.enabled || approving.ownerUid !== owner || approving.accountUid) throw new Refusal();
    }
    const [last, index] = await tx.getAll(machine(p.pc), catalog);
    const device = last?.data(), data = directory.parse(index?.data());
    if (b.revision !== data.revision || (device?.revision ?? 0) !== old.revision) throw new Refusal();
    if (device) await validate(tx, action.proof, user.uid);
    const others = data.slots.filter(s => s.pc !== p.pc);
    // 最後の承認元まで失うと次の登録ができなくなる。停止は端末側だけで行える。
    const enabled = old.keepDevice === true || p.slots.length > 0;
    if (!remote && !enabled) {
      const devices = await tx.get(root.collection("machines").where("enabled", "==", true).limit(accounts.length + 2));
      if (!devices.docs.some(d => d.id !== p.pc && d.get("ownerUid") === owner && !d.get("accountUid"))) throw new Refusal(412);
    }
    if (others.length + p.slots.length > 80) throw new Refusal(429);
    const previous = data.slots.filter(s => s.pc === p.pc);
    const refs = p.slots.map(s => root.collection("grants").doc(s.slot));
    const saved = refs.length ? await tx.getAll(...refs) : [];
    const slots: Listing[] = [...others];
    const grants = [];
    const matches: Record<string, string> = { ...b.matches };
    for (const [i, item] of p.slots.entries()) {
      const prior = saved[i]?.data();
      if (prior && (prior.pc !== p.pc || !prior.enabled || !previous.some(s => s.slot === item.slot))) throw new Refusal();
      const group = item.match ? matches[item.match] ??= randomUUID() : prior?.group ?? randomUUID();
      const project = slots.find(s => s.group === group)?.project ?? item.project;
      const { fields, options } = standard(item.slot, [...(p.text ? ["text" as const] : []), ...(p.history ? ["history" as const] : [])]);
      const grant = { pc: p.pc, generation: 1, slot: item.slot, epoch: (prior?.epoch ?? 0) + 1, fields, options };
      slots.push({ ...grant, name: p.name, project, group });
      grants.push({ boardId, ...grant });
      tx.set(refs[i]!, { ...grant, enabled: true, group });
    }
    for (const s of previous) {
      if (!p.slots.some(g => g.slot === s.slot)) tx.update(root.collection("grants").doc(s.slot), { enabled: false });
      tx.delete(root.collection("views").doc(s.slot));
    }
    const revision = b.revision + 1;
    const result = registration.parse({ pc: p.pc, generation: 1, grants, revision });
    if (link) {
      const remaining = accounts.filter(a => a.id !== link.id);
      if (enabled) {
        remaining.push({ ...link, name: p.name, pc: p.pc, expiresAt: device ? link.expiresAt : expiresAt.toDate().toISOString() });
        if (!device) tx.create(members.doc(user.uid), { enabled: true, role: "viewer", pc: p.pc, expiresAt });
      } else tx.delete(members.doc(user.uid));
      tx.update(root, { links: remaining, waiting: waiting.filter(v => v.email !== link.email) });
    }
    tx.set(machine(p.pc), { ...result, lastTicket: action.ticket, enabled, name: p.name,
      ...(link && { accountUid: user.uid }),
      uid: "win_" + p.pc, ownerUid: owner, digest: p.digest });
    tx.set(catalog, directory.parse({ v: 3, revision, slots }));
    tx.update(root, { revision, first: false, bootstrap: null, matches });
    tx.update(ref, { used: true, result });
    return result;
  });
}
