import { z } from "zod";
import { digest, id, signal, signalKind, time } from "./sync.ts";

export const kind = z.enum([...signalKind.options, "offline", "test"]);
export type Kind = z.infer<typeof kind>;
export const titles: Record<Kind, string> = {
  permission: "承認要求", failed: "応答エラー", verification_failed: "検証失敗", on_hold: "保留",
  decision: "判断が必要", awaiting_review: "レビュー待ち", awaiting_test: "検証待ち", done: "作業完了",
  missing: "今回の報告なし", stopped: "応答終了", awaiting_merge: "取り込み待ち", cancelled: "中止",
  interrupted: "中断", offline: "通信途絶", stalled: "長期停滞", test: "テスト通知",
};
export const notice = z.strictObject({
  id: digest, deviceId: id.nullable(), slotId: id.nullable(), kind, signal: signal.nullable(),
  occurredAt: time, createdAt: time, readAt: time.nullable(), historyOnly: z.boolean(),
});
export type Notice = z.infer<typeof notice>;
export const noticeQuery = z.strictObject({
  id: digest.optional(), unread: z.literal("1").optional(), before: time.optional(), cursor: digest.optional(),
}).refine(q => !!q.before === !!q.cursor);
export const page = z.strictObject({
  items: z.array(notice).max(20), next: z.strictObject({ before: time, cursor: digest }).nullable(),
});
export type Page = z.infer<typeof page>;
export const read = z.strictObject({ id: digest });

export function connection(at: string | null, now: number) {
  return !at ? "waiting" : now - Date.parse(at) < 180000 ? "online" : "offline";
}
