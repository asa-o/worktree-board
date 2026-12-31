import { allowed, preferences, type Preferences } from "../cloud-contract/push.ts";
import { sharedNotice, valid, type SharedNotice } from "../cloud-contract/reader.ts";
import { checkSignal } from "../cloud-contract/sync.ts";
import type { SharedSlot } from "./reader.ts";

// 購読中の対象と登録済みの受取設定を渡す。通知欄に渡せる値を固定文と通知 ID に限定する。
export function notification(n: SharedNotice, slot: SharedSlot, settings: Preferences | null, now: number) {
  if (!sharedNotice.safeParse(n).success || !Number.isFinite(now)) return;
  const view = slot.view, p = preferences.safeParse(settings).data;
  const created = Date.parse(n.createdAt), at = Date.parse(n.signal.occurredAt);
  if (!p || !slot.online || !view || slot.source === "共有停止中" || view.quality !== "complete" || view.skew ||
      n.slot !== slot.slot || !valid(slot, n, now) || !valid(slot, view, now) || n.historyOnly || n.readAt ||
      n.signal.source === "user" || now < created || at > created || now - at >= 600000 ||
      checkSignal(n.signal, view.rows).historyOnly || !allowed(p, n.signal.kind, slot.pc, slot.group, now)) return;
  return { id: n.id, title: "Worktree Board", body: "ボードに新しいお知らせがあります。" };
}
