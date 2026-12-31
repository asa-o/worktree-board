import type { SharedSlot } from "./reader.ts";

// 受信時刻と最終応答は手元の時計で記録する。
export function freshness(slot: SharedSlot, now: number) {
  const v = slot.view;
  if (!v || Date.parse(v.expiresAt) <= now) return slot.problem || "保存期限切れ";
  if (!slot.online) return slot.problem || "切断";
  if (slot.source !== "共有") return slot.source;
  if (!slot.lastSeen) return "接続未確認";
  if (now - Date.parse(slot.lastSeen) >= 180000) return "通信途絶";
  if (v.quality !== "complete") return "一部取得失敗";
  if (v.skew || Math.abs(Date.parse(v.receivedAt) - Date.parse(v.capturedAt)) >= 120000) return "時刻差あり";
  return now - Date.parse(v.receivedAt) >= 600000 ? "前回値" : "同期済み";
}
