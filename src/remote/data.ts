import { summary2, type Permission } from "../cloud-contract/view.ts";
import { snapshot2, allowedText } from "../cloud-contract/progress.ts";
import { fromShared } from "../board-view/model.ts";
import { useEffect, useState } from "react";
import { z } from "zod";
import { snapshot, summary, type Summary } from "../cloud-contract/owner.ts";
import { connection } from "../cloud-contract/notices.ts";
import { ApiError, request } from "./client.ts";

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
          if (!slot.version) continue;
          const old = previous?.cache.get(id);
          if (!slot.receivedAt || Date.parse(data.now) - Date.parse(slot.receivedAt) >= 30 * 86400000) continue;
          if (old && JSON.stringify(previous?.grants[id]) === JSON.stringify(grants[id]) && old.deviceId === pc.deviceId && old.version === slot.version && old.groupId === slot.groupId) cache.set(id, old);
          else missing.push(id);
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

export const healthLabels = { ok: "同期済み", failed: "同期失敗", partial: "一部取得失敗", pending: "同期待ち", oversized: "上限超過" };
export const format = (at: string | number) => new Intl.DateTimeFormat("ja-JP", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short",
}).format(new Date(at));
export function ago(at: string, now: number) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(at)) / 1000));
  return seconds < 60 ? seconds + "秒前" : seconds < 3600 ? Math.floor(seconds / 60) + "分前" :
    seconds < 86400 ? Math.floor(seconds / 3600) + "時間前" : Math.floor(seconds / 86400) + "日前";
}

export function combine({ summary, cache, grants }: View, now: number, offline: boolean) {
  return summary.devices.flatMap(pc => Object.entries(pc.slots).flatMap(([id, slot]) => {
    const item = cache.get(id);
    if (!item || item.deviceId !== pc.deviceId || item.version !== slot.version || slot.groupId !== item.groupId) return [];
    const connected = connection(pc.lastSeen, now) === "online";
    const fresh = !offline && connected && !slot.skew && slot.health === "ok" && !!slot.receivedAt &&
      now - Date.parse(slot.receivedAt) < 600000;
    const group = summary.groups.find(g => g.groupId === slot.groupId)?.name;
    const status = offline ? "現在不明" : !connected ? "通信途絶" : slot.skew ? "時刻または同期遅延を確認" :
      slot.health !== "ok" ? healthLabels[slot.health] : fresh ? "同期済み" : "前回値";
    return item.rows.map(r => {
      const grant = grants[id];
      const detail = grant?.options.includes("detail") ? item.details?.find(d => d.placeId === r.placeId) : undefined;
      const value = fromShared(pc.deviceId, id, r, detail);
      return { grant, detail, key: value.key, value, pc, slot, slotId: id, group, r, status, fresh, received: item.receivedAt,
        running: fresh && value.activity.some(a => a.state === "running" || a.state === "permission"),
        review: fresh && value.priority < 5 };
    });
  }));
}
export type Entry = ReturnType<typeof combine>[number];
