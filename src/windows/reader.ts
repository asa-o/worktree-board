import { doc, getDocFromServer, onSnapshot, Timestamp, type Firestore } from "firebase/firestore";
import { access, type Access, type Snapshot } from "../cloud-contract/windows.ts";
import { allowedHistory, allowedPage, allowedRows, detail, directory, event, graph, pageId, publication, pulse, valid,
  sharedNotice, type SharedNotice, type GraphRead, type Listing, type Publication } from "../cloud-contract/reader.ts";
import type { Milestone } from "../cloud-contract/progress.ts";

type Local = Pick<Snapshot, "rows" | "details"> | "paused" | undefined;
type Source = "共有" | "この PC" | "共有停止中";
export type SharedSlot = Listing & {
  source: Source; lastSeen: string | null; online: boolean; view: Publication | null; problem: string;
};
export type SharedBoard = {
  state: "未設定" | "ログイン前" | "ログイン中" | "接続中" | "受信中" | "切断" | "権限失効" | "更新が必要" | "認証失敗";
  now: number; slots: SharedSlot[];
};
export type History = { items: Milestone[]; next: string | null; expiresAt: string | null };
type Tracked = { listing: Listing; view?: Publication; online: boolean; problem: string };
type Pulse = { at: string | null; online: boolean; blocked: boolean };
type Watch = (path: string, accept: (data: unknown, cached: boolean, denied: boolean) => void) => () => void;
export type Documents = { watch: Watch; get: (path: string) => Promise<unknown> };

function normalize(data: Record<string, unknown> | undefined) {
  return data && Object.fromEntries(Object.entries(data).map(([key, value]) =>
    [key, value instanceof Timestamp ? value.toDate().toISOString() : value]));
}

export function documents(store: Firestore): Documents {
  return {
    watch(path, accept) {
      return onSnapshot(doc(store, path), { includeMetadataChanges: true }, snapshot => {
        accept(normalize(snapshot.data()), snapshot.metadata.fromCache || snapshot.metadata.hasPendingWrites, false);
      }, () => accept(undefined, false, true));
    },
    async get(path) {
      const value = await getDocFromServer(doc(store, path));
      return normalize(value.data());
    },
  };
}

export function observePlaces(source: Documents, boardId: string, clock: () => number,
  notify: () => void, local?: (grant: Access) => Local) {
  const path = "boardsV3/" + boardId;
  let revision = 0, closed = false, connected = false, epoch = 0;
  let state: SharedBoard["state"] = "接続中";
  const stops: (() => void)[] = [];
  const slots = new Map<string, Tracked>(), pulses = new Map<string, Pulse>();
  const continuations = new Map<string, { scope: string; expires: number; root?: string }>();
  function continuation(cursor: string, key: string) {
    const link = continuations.get(cursor);
    if (!link || link.scope !== key || link.expires <= clock()) throw new Error();
    return link;
  }
  function clear() {
    epoch++;
    stops.splice(0).forEach(stop => stop());
    slots.clear();
    pulses.clear();
    continuations.clear();
    revision = 0;
  }
  function subscribe(s: Listing) {
    const token = epoch;
    if (!pulses.has(s.pc)) {
      const heartbeat: Pulse = { at: null, online: false, blocked: false };
      pulses.set(s.pc, heartbeat);
      stops.push(source.watch(path + "/pulses/" + s.pc, (data, cached, denied) => {
        if (epoch !== token) return;
        heartbeat.online = !cached && !denied;
        if (!cached) {
          const value = pulse.safeParse(data).data;
          heartbeat.at = value?.generation === s.generation ? value.receivedAt : null;
          heartbeat.blocked = denied || !!data && value?.generation !== s.generation;
          if (heartbeat.blocked) {
            for (const item of slots.values()) if (item.listing.pc === s.pc) block(item, "PC の登録を確認してください");
          }
        }
        notify();
      }));
    }
    const item: Tracked = { listing: s, online: false, problem: "初回受信待ち" };
    slots.set(s.slot, item);
    stops.push(source.watch(path + "/views/" + s.slot, (data, cached, denied) => {
      if (epoch !== token) return;
      item.online = !cached && !denied;
      if (!cached) {
        const value = publication.safeParse(data).data;
        if (pulses.get(s.pc)?.blocked) block(item, "PC の登録を確認してください");
        else if (denied || !value || !valid(s, value, clock()) || !allowedRows(s, value)) {
          block(item, denied ? "共有解除または期限切れ" : !data ? "初回受信待ち" :
            value ? "期限・許可を確認してください" : "未対応の一覧");
        } else {
          if (value.version !== item.view?.version) invalidate(s.slot);
          item.view = value;
          item.problem = "";
        }
      }
      notify();
    }));
  }
  function invalidate(slot: string) {
    for (const [key, link] of continuations) if (link.scope.startsWith(slot + "/")) continuations.delete(key);
  }
  function block(item: Tracked, problem: string) {
    delete item.view;
    item.problem = problem;
    invalidate(item.listing.slot);
  }
  const unsubscribe = source.watch(path + "/directory/current", (data, cached, denied) => {
    if (closed) return;
    connected = !cached && !denied;
    if (cached) state = revision ? "切断" : "接続中";
    else {
      const current = directory.safeParse(data).data;
      if (denied || !current) {
        clear();
        state = denied ? "権限失効" : "更新が必要";
      } else {
        state = "受信中";
        if (current.revision !== revision) {
          clear();
          revision = current.revision;
          current.slots.forEach(subscribe);
        }
      }
    }
    notify();
  });

  function read(item: Tracked) {
    const s = item.listing, heartbeat = pulses.get(s.pc)!;
    if (item.view && !valid(s, item.view, clock())) block(item, "保存期限切れ");
    const online = connected && heartbeat.online && item.online;
    const saved = item.view;
    const current = online && saved && local?.(access.strip().parse({ ...s, boardId }));
    const own = current && current !== "paused" ? current : undefined;
    const output: SharedSlot = { ...s, problem: item.problem, lastSeen: heartbeat.at, online,
      source: own ? "この PC" : current === "paused" ? "共有停止中" : "共有",
      view: saved && own ? { ...saved, rows: own.rows } : saved ?? null };
    return { output, own };
  }
  function target(key: string, version: string, placeId?: string | null) {
    const item = slots.get(key);
    if (!item || item.view?.version !== version) throw new Error();
    const { output, own } = read(item);
    if (!output.online || !output.view || placeId && !output.view.rows.some(r => r.placeId === placeId)) throw new Error();
    return { item, s: item.listing, view: output.view, own };
  }
  async function fetchDocument(item: Tracked, version: string, suffix: string) {
    const slot = item.listing.slot;
    const data = await source.get(path + "/views/" + slot + "/" + suffix);
    if (target(slot, version).item !== item) throw new Error();
    return data;
  }
  return {
    current(): SharedBoard {
      return { state, now: clock(), slots: Array.from(slots.values(), item => read(item).output) };
    },
    async readDetail(slot: string, version: string, placeId: string) {
      const { item, s, own, view } = target(slot, version, placeId);
      if (!s.options.includes("detail")) throw new Error();
      if (own) return own.details?.find(d => d.placeId === placeId) ?? null;
      const data = detail.parse(await fetchDocument(item, version, "details/" + version));
      if (!valid(s, data, clock()) || data.version !== version || data.details.length !== view.rows.length ||
          data.details.some((d, i) => d.placeId !== view.rows[i]?.placeId)) throw new Error();
      return data.details.find(d => d.placeId === placeId) ?? null;
    },
    async readTimeline(slot: string, version: string, placeId: string, cursor: string | null): Promise<History> {
      const { item, s, view } = target(slot, version, placeId);
      const key = [slot, version, placeId, "events"].join("/");
      if (!s.options.includes("timeline")) throw new Error();
      if (cursor) continuation(cursor, key);
      const items: Milestone[] = [];
      const head = view.heads?.[placeId];
      let next = cursor ?? (head && Date.parse(head.expiresAt) > clock() ? head.id : null);
      let expiresAt: string | null = null;
      while (next && items.length < 20) {
        const e = event.parse(await fetchDocument(item, version, "events/" + next));
        if (!valid(s, e, clock()) || !allowedHistory(s, e, placeId) || e.item.id !== next ||
            items.length && items.at(-1)!.order <= e.item.order) throw new Error();
        if (!expiresAt || e.expiresAt < expiresAt) expiresAt = e.expiresAt;
        items.push(e.item);
        next = e.previous && Date.parse(e.previous.expiresAt) > clock() ? e.previous.id : null;
      }
      if (next && expiresAt) continuations.set(next, { scope: key, expires: Date.parse(expiresAt) });
      return { items, next, expiresAt };
    },
    async readNotices(slot: string, version: string, cursor: string | null) {
      const { item, s, view } = target(slot, version);
      const head = view.noticeHead;
      const key = [slot, version, "notices", head?.id ?? ""].join("/");
      if (cursor) continuation(cursor, key);
      let next = cursor ?? (head && Date.parse(head.expiresAt) > clock() ? head.id : null);
      const items: SharedNotice[] = [];
      let expires = Infinity;
      while (next && items.length < 20) {
        const data = await source.get(path + "/feeds/slot_" + slot + "/notices/" + next);
        const current = target(slot, version);
        const value = sharedNotice.parse(data);
        if (current.item !== item || current.view.noticeHead?.id !== head?.id || value.id !== next ||
            value.slot !== slot || !valid(s, value, clock()) || items.some(n => n.id === next)) throw new Error();
        items.push(value);
        expires = Math.min(expires, Date.parse(value.expiresAt));
        next = value.previous && Date.parse(value.previous.expiresAt) > clock() ? value.previous.id : null;
      }
      if (next) continuations.set(next, { scope: key, expires });
      return { items, next };
    },
    async readGraph(q: GraphRead) {
      const { item, s } = target(q.slot, q.version, q.placeId);
      const key = [q.slot, q.version, q.placeId, q.kind].join("/");
      if (!s.options.includes(q.kind)) throw new Error();
      const previous = q.cursor && continuation(q.cursor, key);
      const page = graph.parse(await fetchDocument(item, q.version, "pages/" + pageId(q)));
      if (!valid(s, page, clock()) || !allowedPage(s, page, q) || page.next && page.next === page.cursor ||
          previous && (previous.root !== page.root || previous.expires <= clock())) throw new Error();
      if (page.next) continuations.set(page.next, { scope: key, root: page.root,
        expires: Math.min(previous ? previous.expires : Infinity, Date.parse(page.expiresAt)) });
      return page;
    },
    close() {
      closed = true;
      unsubscribe();
      clear();
    },
  };
}
