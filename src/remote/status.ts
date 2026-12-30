import { connection } from "../cloud-contract/notices.ts";
import type { Slot } from "../cloud-contract/owner.ts";

export const healthLabels = { ok: "同期済み", failed: "同期失敗", partial: "一部取得失敗", pending: "同期待ち", oversized: "上限超過" };

export function freshness(lastSeen: string | null, slot: Slot, now: number, offline: boolean) {
  const connected = connection(lastSeen, now) === "online";
  const fresh = !offline && connected && !slot.skew && slot.health === "ok" && !!slot.receivedAt &&
    now - Date.parse(slot.receivedAt) < 600000;
  const status = offline ? "現在不明" : !connected ? "通信途絶" : slot.skew ? "時刻または同期遅延を確認" :
    slot.health !== "ok" ? healthLabels[slot.health] : fresh ? "同期済み" : "前回値";
  return { fresh, status };
}

export function retained(slot: Slot, now: number) {
  return slot.version > 0 && !!slot.receivedAt && now - Date.parse(slot.receivedAt) < 30 * 86400000;
}
