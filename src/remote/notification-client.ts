import { z } from "zod";
import { id } from "../cloud-contract/sync.ts";

const key = z.strictObject({ id, generation: z.int().positive() });
export function current() {
  try { return key.safeParse(JSON.parse(localStorage.getItem("board.subscription") ?? "null")).data; }
  catch { return; }
}
export function message() {
  try { return localStorage.getItem("board.removal") ? "通知の解除が未確認です。管理画面で通知先を確認してください。" : ""; }
  catch { return "この端末の通知設定を確認できません。"; }
}

// ログアウトは閲覧・管理とも端末で完結させる。サーバー側の解除確認は管理画面に残す。
export async function disconnect() {
  const own = current();
  if (own) {
    try {
      localStorage.removeItem("board.subscription");
      localStorage.setItem("board.removal", own.id);
    } catch { /* 保存先の障害でも購読の解除を試みる。 */ }
  }
  const worker = await navigator.serviceWorker?.getRegistration();
  const subscription = await worker?.pushManager?.getSubscription();
  await subscription?.unsubscribe();
}
export async function serviceWorker() {
  if ("serviceWorker" in navigator) {
    await navigator.serviceWorker.register("/sw.js", { type: "module", scope: "/" });
    return navigator.serviceWorker.ready;
  }
}
