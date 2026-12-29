import { useEffect, useState } from "react";
import { z } from "zod";
import { snapshot, summary, type Summary, type Snapshot } from "../cloud-contract/owner.ts";
import { connection, titles } from "../cloud-contract/notices.ts";
import { ApiError, request } from "./client.ts";

export const refresh = () => window.dispatchEvent(new Event("board-refresh"));
interface View { summary: Summary; cache: Map<string, Snapshot>; at: number; last: number }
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
        const data = summary.parse(await request("summary"));
        const at = performance.now();
        const cache = new Map<string, Snapshot>();
        const missing: string[] = [];
        for (const pc of data.devices) for (const [id, slot] of Object.entries(pc.slots)) {
          if (!slot.version) continue;
          const old = previous?.cache.get(id);
          if (old && old.version >= slot.version) cache.set(id, old);
          else missing.push(id);
        }
        while (missing.length) {
          const keys = missing.splice(0, 8);
          for (const item of z.array(snapshot).parse(await request("snapshots?slots=" + keys.join(",")))) {
            const slot = data.devices.find(d => d.deviceId === item.deviceId)?.slots[item.slotId];
            if (!slot || item.version < slot.version || !keys.includes(item.slotId)) continue;
            if (item.version > slot.version) { again = true; continue; }
            cache.set(item.slotId, item);
          }
        }
        if (enabled && current === version) {
          previous = { summary: data, cache, at, last: Date.now() };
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
export const attention = {
  ...titles, conflicts: "競合あり", multiple: "複数セッションが稼働中", pending: "関連付け待ち",
  outside: "完了報告後も履歴外", outdated: "先端の照合が必要", head: "報告と異なる先端",
  git: "Git 要確認", stale: "更新途絶",
};
export const format = (at: string | number) => new Intl.DateTimeFormat("ja-JP", {
  month: "numeric", day: "numeric", hour: "2-digit", minute: "2-digit", second: "2-digit", timeZoneName: "short",
}).format(new Date(at));
export function ago(at: string, now: number) {
  const seconds = Math.max(0, Math.floor((now - Date.parse(at)) / 1000));
  return seconds < 60 ? seconds + "秒前" : seconds < 3600 ? Math.floor(seconds / 60) + "分前" :
    seconds < 86400 ? Math.floor(seconds / 3600) + "時間前" : Math.floor(seconds / 86400) + "日前";
}

export function combine({ summary, cache }: View, now: number, offline: boolean) {
  return summary.devices.flatMap(pc => Object.entries(pc.slots).flatMap(([id, slot]) => {
    const item = cache.get(id);
    if (!item) return [];
    const connected = connection(pc.lastSeen, now) === "online";
    const fresh = !offline && connected && !slot.skew && slot.health === "ok" && !!slot.receivedAt &&
      now - Date.parse(slot.receivedAt) < 600000;
    const group = summary.groups.find(g => g.groupId === slot.groupId)?.name;
    const status = offline ? "現在不明" : !connected ? "通信途絶" : slot.skew ? "時刻または同期遅延を確認" :
      slot.health !== "ok" ? healthLabels[slot.health] : fresh ? "同期済み" : "前回値";
    return item.rows.map(r => ({
      key: id + "/" + r.placeId, pc, slot, group, r, status, fresh, received: item.receivedAt,
      running: fresh && r.activity.some(a => a.state === "running" || a.state === "permission"),
      review: fresh && !!r.attention,
    }));
  })).sort((a, b) => Number(b.review) - Number(a.review) || Number(b.running) - Number(a.running) ||
    b.r.observedAt.localeCompare(a.r.observedAt));
}
export type Entry = ReturnType<typeof combine>[number];
