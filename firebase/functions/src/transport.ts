import type { Message } from "firebase-admin/messaging";

export type Send = (message: Message) => Promise<void>;

// 試験では実際の宛先やメッセージを残さず、通知 ID だけを記録する。
export function recorder(record: (notice: string) => void): Send {
  return async message => {
    if (!message.data?.id || !("fid" in message)) throw new Error("通知の形式が不正です");
    record(message.data.id);
  };
}
