import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import { allowedPage, graph, sharedNotice, valid, type GraphRead, type Listing, type Publication } from "../cloud-contract/reader.ts";
import { allowedEvent, timeline, type Milestone } from "../cloud-contract/progress.ts";
import { decodeSnapshot, packetId, type Access, type Snapshot } from "../cloud-contract/windows.ts";
import { digest } from "../cloud-contract/sync.ts";
import { grant, type Channel, type Update } from "./direct.ts";

export type ReaderAction = "open" | "close" | "refresh";
export type SharedSlot = Listing & {
  source: "共有" | "この PC" | "共有停止中"; lastSeen: string | null; online: boolean; view: Publication | null; problem: string;
};
export type SharedBoard = {
  state: "未設定" | "接続中" | "受信中" | "切断" | "権限失効";
  now: number; slots: SharedSlot[];
};
export type Portion = SharedBoard & { revision: number; more: boolean };
export type History = { items: Milestone[]; next: string | null; expiresAt: string | null };
type Item = { slot: SharedSlot; access: Access; details: Snapshot["details"]; seq: number; cursors: Map<string, string> };
const notices = z.strictObject({ items: z.array(sharedNotice).max(20), next: digest.nullable() });

// 閲覧値はメモリのみ。送信元ごとに別の接続を割り当て、別端末・旧接続の遅延応答を採用しない。
export function reader(enabled: () => boolean, notify: () => void, refresh: () => void, clock = Date.now) {
  const slots = new Map<string, Item>();
  const links = new Map<string, Channel>();
  let revision = 0;
  function changed() { revision++; notify(); }
  function disconnect(pc: string, forget = false) {
    links.delete(pc);
    for (const [key, item] of slots) if (item.slot.pc === pc) {
      if (forget) slots.delete(key);
      else item.slot.online = false;
    }
    changed();
  }
  function connect(pc: string, name: string, local: string, link: Channel) {
    disconnect(pc);
    links.set(pc, link);
    let initialized = false;
    return (data: Update) => {
      if (links.get(pc) !== link) throw new Error();
      const now = clock(), at = new Date(now).toISOString();
      if (data.kind === "catalog") {
        if (data.pc !== pc || data.recipient !== local) throw new Error();
        // 目録全体を確認してから置き換える。末尾の不正な項目で先頭の作業を失わないようにする。
        const updates = data.slots.map(entry => {
          const access = grant(pc, local, entry);
          const old = slots.get(entry.slot);
          if (old && old.slot.pc !== pc) throw new Error();
          const retain = old?.access.epoch === access.epoch;
          if (retain && (!isDeepStrictEqual(access, old.access) || old.slot.project !== entry.project)) throw new Error();
          return { entry, access, retain };
        });
        for (const [key, item] of slots) {
          if (item.slot.pc === pc && !data.slots.some(s => s.slot === key)) slots.delete(key);
        }
        for (const { entry, access, retain } of updates) {
          // 同じ許可世代では再接続しても通番を引き継ぐ。
          if (retain) continue;
          const { boardId, ...scope } = access;
          slots.set(entry.slot, { access, details: null, seq: 0, cursors: new Map(), slot: { ...scope, name, project: entry.project,
            group: entry.slot, lastSeen: at, online: true, source: "共有", view: null, problem: "初回受信待ち" } });
        }
        initialized = true;
      } else if (!initialized) throw new Error();
      else if (data.kind === "beat") {
        for (const { slot } of slots.values()) if (slot.pc === pc) slot.lastSeen = at;
      } else {
        const item = slots.get(data.slot);
        if (item?.slot.pc !== pc) throw new Error();
        const s = item.slot;
        if (data.kind === "pending") {
          s.problem = "送信元で取得保留";
          s.online = false;
        } else {
          const value = decodeSnapshot(Buffer.from(JSON.stringify(data.value)), item.access);
          if (!value || value.seq <= item.seq) throw new Error();
          item.seq = value.seq;
          item.cursors.clear();
          s.lastSeen = at;
          s.online = true;
          s.problem = "";
          if (value.quality === "partial" && s.view) {
            s.view = { ...s.view, quality: "partial" };
          } else {
            item.details = value.details;
            s.view = { v: 3, pc, epoch: value.epoch, generation: s.generation, version: packetId(value),
              quality: value.quality, rows: value.rows, receivedAt: at, capturedAt: value.capturedAt,
              skew: Math.abs(now - Date.parse(value.capturedAt)) >= 120000,
              expiresAt: new Date(now + 30 * 86400000).toISOString(), noticeHead: data.head };
          }
        }
      }
      changed();
    };
  }
  function target(key: string, version: string, place?: string | null) {
    const item = slots.get(key);
    const view = item?.slot.view;
    if (!item || !view || view.version !== version || Date.parse(view.expiresAt) <= clock() ||
        place && !view.rows.some(r => r.placeId === place)) throw new Error();
    return item;
  }
  async function ask(input: Parameters<Channel["read"]>[0]) {
    const { slot, version } = input.input;
    const item = target(slot, version, "placeId" in input.input ? input.input.placeId : null);
    const s = item.slot, link = links.get(s.pc);
    if (!link || !s.online || s.view?.quality !== "complete" ||
        input.kind === "graph" && !s.options.includes(input.input.kind)) throw new Error();
    const { cursor } = input.input;
    const path = [input.kind, "placeId" in input.input ? input.input.placeId : ""].join("/");
    const root = cursor ? item.cursors.get(path + "/" + cursor) : undefined;
    if (cursor && root === undefined) throw new Error();
    const seq = item.seq;
    const value = await link.read(input);
    if (links.get(s.pc) !== link || target(slot, version) !== item || item.seq !== seq || !s.online) throw new Error();
    return { s, value, more(next: string | null, pageRoot = "") {
      if (root !== undefined && root !== pageRoot || next && next === cursor) throw new Error();
      if (next) item.cursors.set(path + "/" + next, pageRoot);
    } };
  }
  const api = {
    connect, disconnect,
    change(action: ReaderAction) {
      if (action === "refresh") {
        refresh();
        for (const link of links.values()) link.send({ kind: "refresh" });
      }
    },
    read(offset: number, expected?: number): Portion {
      if (offset && revision !== expected) throw new Error();
      const list = Array.from(slots.values(), v => v.slot);
      return { state: !enabled() ? "未設定" : links.size ? "受信中" : "切断", now: clock(), revision,
        slots: list.slice(offset, offset + 4), more: list.length > offset + 4 };
    },
    async readDetail(slot: string, version: string, place: string) {
      const item = target(slot, version, place);
      return item.details?.find(d => d.placeId === place) ?? null;
    },
    async readTimeline(slot: string, version: string, placeId: string, cursor: string | null): Promise<History> {
      const { s, value, more } = await ask({ kind: "timeline", input: { slot, version, placeId, cursor } });
      const data = timeline.parse(value);
      if (data.items.some(m => m.placeId !== placeId || !allowedEvent({ ...s, slotId: slot, omitted: 0, rows: 0 }, m))) throw new Error();
      more(data.next);
      return { ...data, expiresAt: s.view!.expiresAt };
    },
    async readNotices(slot: string, version: string, cursor: string | null) {
      const { s, value, more } = await ask({ kind: "notices", input: { slot, version, cursor } });
      const data = notices.parse(value);
      if (data.items.some(n => n.slot !== slot || !valid(s, n, clock()))) throw new Error();
      more(data.next);
      return data;
    },
    async graph(input: GraphRead) {
      const { s, value, more } = await ask({ kind: "graph", input });
      const page = graph.parse(value);
      if (!valid(s, page, clock()) || !allowedPage(s, page, input)) throw new Error();
      more(page.next, page.root);
      return page;
    },
  };
  return api;
}
