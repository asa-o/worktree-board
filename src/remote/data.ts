import type { LiveView } from "../cloud-contract/live.ts";
import { summary2, type Permission } from "../cloud-contract/view.ts";
import { snapshot2, allowedText } from "../cloud-contract/progress.ts";
import { live } from "../board-view/local.ts";
import { fromShared } from "../board-view/model.ts";
import { useEffect, useState } from "react";
import { z } from "zod";
import { snapshot, summary, type Summary } from "../cloud-contract/owner.ts";
import { freshness, retained } from "./status.ts";
export { healthLabels } from "./status.ts";
import { ApiError, request } from "./client.ts";

// 管理画面への案内用。権限の判定は各 API が毎回行う。
export function useAccess(uid: string | undefined) {
  const [result, set] = useState<{ uid: string; role: "admin" | "viewer" | "denied" | "error" }>();
  useEffect(() => {
    if (!uid) { set(undefined); return; }
    const controller = new AbortController();
    void request("access", undefined, controller.signal).then(data => {
      const { admin } = z.strictObject({ admin: z.boolean() }).parse(data);
      if (!controller.signal.aborted) set({ uid, role: admin ? "admin" : "viewer" });
    }).catch(e => {
      if (!controller.signal.aborted) set({ uid, role: e instanceof ApiError && [401, 403].includes(e.code) ? "denied" : "error" });
    });
    return () => controller.abort();
  }, [uid]);
  return result?.uid === uid ? result?.role : undefined;
}

export const refresh = () => window.dispatchEvent(new Event("board-refresh"));
type Snapshot = z.infer<typeof snapshot2>;
export interface View { grants: Record<string, Permission>; history: boolean; summary: Summary; cache: Map<string, Snapshot>; at: number; last: number }
export function useData() {
  const [view, set] = useState<View>();
  const [error, warn] = useState("");
  const [now, time] = useState(0);
  useEffect(() => {
    let enabled = true, busy = false, again = false, version = 0;
    let previous: View | undefined;
    async function load() {
      if (!enabled || (document.hidden && previous)) return;
      if (busy) { again = true; return; }
      busy = true;
      const current = ++version;
      try {
        let data: Summary;
        let grants: Record<string, Permission> = {};
        let history = false, v2 = false;
        try {
          const value = summary2.parse(await request("v2/summary"));
          grants = value.grants;
          history = value.history;
          data = value;
          v2 = true;
        } catch (e) {
          if (!(e instanceof ApiError && [404, 426].includes(e.code))) throw e;
          data = summary.parse(await request("summary"));
        }
        const at = performance.now();
        const cache = new Map<string, Snapshot>();
        const missing: string[] = [];
        for (const pc of data.devices) for (const [id, slot] of Object.entries(pc.slots)) {
          if (!retained(slot, Date.parse(data.now))) continue;
          const old = previous?.cache.get(id);
          if (old && JSON.stringify(previous?.grants[id]) === JSON.stringify(grants[id]) && old.deviceId === pc.deviceId && old.version === slot.version && old.groupId === slot.groupId) cache.set(id, old);
          else missing.push(id);
        }
        if (!enabled || current !== version) return;
        // 別枠の読み込みに失敗しても、失効を確認できた枠は表示に戻さない。
        if (previous && (previous.history && !history || [...previous.cache.keys()].some(id =>
          !data.devices.some(pc => pc.slots[id] && retained(pc.slots[id]!, Date.parse(data.now))) ||
          JSON.stringify(previous?.grants[id]) !== JSON.stringify(grants[id])))) {
          previous = { grants, history, summary: data, cache: new Map(cache), at, last: previous.last };
          set(previous);
        }
        while (missing.length) {
          const keys = missing.splice(0, 8);
          for (const item of z.array(v2 ? snapshot2 : snapshot).parse(await request((v2 ? "v2/" : "") + "snapshots?slots=" + keys.join(",")))) {
            const slot = data.devices.find(d => d.deviceId === item.deviceId)?.slots[item.slotId];
            if (!slot || item.version < slot.version || !keys.includes(item.slotId)) continue;
            if (item.version > slot.version) { again = true; continue; }
            if (item.groupId !== slot.groupId || item.rows.some(r => !allowedText(slot.fields, r.text))) throw new ApiError(403);
            cache.set(item.slotId, item);
          }
        }
        if (enabled && current === version) {
          previous = { grants, history, summary: data, cache, at, last: Date.now() };
          set(previous); warn(""); time(Date.parse(data.now) + performance.now() - at);
        }
      } catch (e) {
        if (!enabled || current !== version) return;
        if (e instanceof ApiError && [401, 403].includes(e.code)) {
          set(undefined); previous = undefined; warn(e.message);
        } else warn("閲覧端末がオフライン、またはサーバーに接続できません。現在の稼働は不明です。");
      } finally {
        busy = false;
        if (again) { again = false; void load(); }
      }
    }
    const offline = () => { version++; warn("閲覧端末がオフラインです。現在の稼働は不明です。"); };
    const tick = setInterval(load, 20000);
    const clock = setInterval(() => {
      if (previous && !document.hidden) time(Date.parse(previous.summary.now) + performance.now() - previous.at);
    }, 1000);
    const events = ["board-refresh", "online", "pageshow", "focus"];
    for (const event of events) window.addEventListener(event, load);
    window.addEventListener("offline", offline);
    document.addEventListener("visibilitychange", load);
    void load();
    return () => {
      enabled = false; clearInterval(tick); clearInterval(clock);
      for (const event of events) window.removeEventListener(event, load);
      window.removeEventListener("offline", offline);
      document.removeEventListener("visibilitychange", load);
    };
  }, []);
  return { view, error, now };
}

export const format = (at: string | number) => new Intl.DateTimeFormat("ja-JP", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short",
}).format(new Date(at));

// クラウドで確認した実枠と保存済みの履歴はそのまま、表示用のグループだけを置き換える。
export function presentation(view: View): View {
  const display = (view.summary as Summary & { display?: Record<string, string> }).display;
  if (!display) return view;
  const cache = new Map(view.cache);
  const devices = view.summary.devices.map(pc => ({ ...pc, slots: Object.fromEntries(Object.entries(pc.slots).map(([id, slot]) => {
    const groupId = display[id];
    if (!groupId) return [id, slot];
    const item = cache.get(id);
    if (item) cache.set(id, { ...item, groupId });
    return [id, { ...slot, groupId }];
  })) }));
  return { ...view, summary: { ...view.summary, devices }, cache };
}

export function combine({ summary, cache, grants }: View, now: number, offline: boolean, local?: LiveView) {
  return summary.devices.flatMap(pc => Object.entries(pc.slots).flatMap(([id, slot]) => {
    const own = local?.deviceId === pc.deviceId;
    const here = own && !local.paused ? local.slots.find(s => s.slotId === id) : undefined;
    const current = here && here.rows.every(r => allowedText(slot.fields, r.text)) ? here : undefined;
    const saved = cache.get(id);
    const item = current ?? (saved && saved.deviceId === pc.deviceId && saved.version === slot.version &&
      slot.groupId === saved.groupId && retained(slot, now) ? saved : undefined);
    if (!item) return [];
    const { status, fresh } = current ? { status: "この PC の最新", fresh: true } :
      own && local.paused ? { status: "共有停止中", fresh: false } : freshness(pc.lastSeen, slot, now, offline);
    const group = summary.groups.find(g => g.groupId === slot.groupId)?.name;
    return item.rows.map(r => {
      const grant = grants[id];
      const detail = grant?.options.includes("detail") ? item.details?.find(d => d.placeId === r.placeId) : undefined;
      const value = fromShared(pc.deviceId, id, r, detail);
      return { grant, detail, key: value.key, value, pc, slot, slotId: id, group, r, status, fresh, received: saved?.receivedAt ?? summary.now, local: !!current,
        running: fresh && value.activity.some(live),
        review: fresh && value.priority < 5 };
    });
  }));
}
export type Entry = ReturnType<typeof combine>[number];
