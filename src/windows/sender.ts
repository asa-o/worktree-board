import { randomInt, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BoardService } from "../board/service.ts";
import { origin } from "../cloud/origin.ts";
import { packetId, type Snapshot } from "../cloud-contract/windows.ts";
import type { Git } from "../git/read.ts";
import { grant, type Channel, type Entry, type Query } from "./direct.ts";
import { historySource } from "./history.ts";
import { journal } from "./journal.ts";
import { consume, key, openOutbox, pause, prepare, select, type Selection } from "./sharing.ts";

export type Project = { name: string; project: string; slot: string; stamp: string };
export type Choices = { text: boolean; history: boolean; projects: Project[] };
type Answer = Awaited<ReturnType<typeof historySource>>;

// 同じ PC でも相手ごとに許可と別 ID を分離する。切断中に送信待ちの古い一覧を積み上げない。
export function sender(source: DatabaseSync, service: Pick<BoardService, "confirmed" | "historyVersions" | "commits" | "worktreeCommits">,
  git: Git, pc: string, recipient: string,
  matchKey: Buffer, choices: Choices, connection: () => Channel | undefined, clock = Date.now) {
  const db = openOutbox();
  let active = true, busy = false, revision = 0;
  const slots = choices.projects.map(p => {
    const entry: Entry = { slot: p.slot, project: p.name, text: choices.text, history: choices.history,
      epoch: randomInt(1, 2147483647) };
    const access = grant(pc, recipient, entry);
    return { p, entry, access, date: 0, verified: false, due: 0, dirty: true, published: undefined as Snapshot | undefined,
      report: "準備中", answer: undefined as Answer, log: journal() };
  });
  type Slot = typeof slots[number];
  const selection: Selection = { enabled: true, target: { boardId: recipient, pc, generation: 1 },
    extra: [...choices.text ? ["text" as const] : [], ...choices.history ? ["history" as const] : []],
    slots: slots.map(({ p, access }) => ({ project: p.project, stamp: p.stamp, grant: access })) };
  function current(s: Slot) {
    if (!active || !s.verified) return "停止";
    return select(service.confirmed(), selection, s.p.project, s.p.stamp);
  }
  function catalog() {
    connection()?.send({ kind: "catalog", pc, recipient,
      slots: active ? slots.filter(s => typeof current(s) !== "string").map(s => s.entry) : [] });
  }
  function revoke(s: Slot) {
    if (s.verified) {
      s.verified = false;
      s.answer = undefined;
      s.published = undefined;
      s.log = journal();
      pause(db, s.access);
      catalog();
    }
    s.report = "対象・接続先を確認";
  }
  async function allowed(s: Slot) {
    const item = service.confirmed().projects.find(p => p.id === s.p.project);
    if (!item?.monitoring || item.localOnly) return false;
    try { return (await origin(git, item, matchKey, 1)).stamp === s.p.stamp; }
    catch { return false; }
  }
  function pending(s: Slot, message: string) {
    s.log.missing();
    s.answer = undefined;
    s.published = undefined;
    s.report = message;
    s.due = clock() + 10000;
    connection()?.send({ kind: "pending", slot: s.entry.slot });
  }
  async function update(s: Slot, start: number) {
    const permitted = await allowed(s);
    if (!active || start !== revision) return;
    s.date = clock();
    if (!permitted) { revoke(s); s.due = s.date + 30000; return; }
    const first = !s.verified;
    s.verified = true;
    if (typeof current(s) === "string") { revoke(s); return; }
    if (first) catalog();
    const board = service.confirmed();
    if (board.scanning) { s.due = s.date + 1500; return; }
    const result = prepare(db, board, s.p.project, s.access, s.date, source);
    if (typeof result === "string") { pending(s, result); return; }
    const value = result.value;
    let recorded = false;
    try {
      // 履歴の準備だけが失敗しても、確定した一覧と時系列の更新は続ける。
      const read = choices.history ? await historySource(db, service, s.access, () => current(s), clock).catch(() => undefined) : undefined;
      if (!active || start !== revision || typeof current(s) === "string") return;
      s.log.update(value, s.date);
      recorded = value.quality === "complete";
      s.published = value;
      s.answer = read;
      s.report = value.quality === "partial" ? "一部取得失敗" : value.rows.length + "件" +
        (result.omitted ? "・除外 " + result.omitted + "項目" : "") + (choices.history && !read ? "・Git 履歴は取得保留" : "");
      connection()?.send({ kind: "snapshot", slot: s.entry.slot, value, head: s.log.head() });
      const stream = key(s.access);
      const more = db.prepare("SELECT 1 FROM signal WHERE slot=? LIMIT 1").get(stream);
      const delayed = db.prepare("SELECT min(due) AS due FROM delayed WHERE slot=? AND done=0").get(stream);
      s.due = Math.min(s.date + (more ? 5000 : 30000), Number(delayed?.due ?? Infinity));
    } finally { if (active) consume(db, value, recorded); }
  }
  async function tick() {
    if (!active || busy) return;
    busy = true;
    try {
      for (const s of slots) {
        if (!active) break;
        if (!s.dirty && clock() < s.due) continue;
        if (s.date && clock() - s.date < 1500) continue;
        s.dirty = false;
        try { await update(s, revision); }
        catch { if (active) pending(s, "取得できません"); }
      }
    } finally { busy = false; }
  }
  function change(ids?: string[]) {
    if (!active) return;
    const board = service.confirmed();
    const changed = ids && new Set(ids);
    const rows = changed && board.rows.filter(r => changed.has(r.id));
    for (const s of slots) {
      if (s.verified && typeof current(s) === "string") revoke(s);
      if (!rows?.length || rows.length !== changed?.size || rows.some(r => r.projectId === s.p.project)) s.dirty = true;
    }
  }
  function refresh() {
    revision++;
    catalog();
    for (const s of slots) { s.dirty = true; s.date = 0; }
    void tick();
  }
  async function answer(q: Query) {
    const s = slots.find(s => s.entry.slot === q.input.slot);
    const value = s?.published;
    if (!s || !value || value.quality !== "complete" || q.input.version !== packetId(value) ||
        typeof current(s) === "string" || !await allowed(s) || s.published !== value || typeof current(s) === "string") return;
    if (q.kind === "notices") return s.log.notices(q.input.cursor);
    if (q.kind === "timeline") return s.log.events(q.input.placeId, q.input.cursor);
    if (!s.answer || !s.access.options.includes(q.input.kind)) return;
    const at = clock();
    const result = await s.answer({ v: 3, boardId: recipient, pc, generation: value.generation, epoch: value.epoch, query: q.input, requestId: randomUUID(),
      lease: randomUUID(), expiresAt: new Date(at + 30000).toISOString(), until: new Date(at + 15000).toISOString() });
    if (!result || s.published !== value || typeof current(s) === "string") return;
    const { version, kind, placeId, cursor } = q.input;
    return { ...result, v: 3, pc, generation: value.generation, epoch: value.epoch, version, kind, placeId, cursor,
      at: new Date(at).toISOString(), expiresAt: new Date(at + 300000).toISOString() };
  }
  return { tick, change, refresh, answer, reports: () => slots.map(s => s.p.name + "　" + s.report),
    stop() { active = false; catalog(); db.close(); } };
}
