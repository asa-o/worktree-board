import { z } from "zod";
import { id } from "../cloud-contract/sync.ts";

const key = z.strictObject({ id, generation: z.int().positive() });
export function current() {
  try { return key.safeParse(JSON.parse(localStorage.getItem("board.subscription") ?? "null")).data; }
  catch { return; }
}
export function message() {
  return localStorage.getItem("board.removal") ? "通知の解除が未確認です。管理画面で通知先を確認してください。" : "";
}
export async function serviceWorker() {
  if ("serviceWorker" in navigator) {
    await navigator.serviceWorker.register("/sw.js", { type: "module", scope: "/" });
    return navigator.serviceWorker.ready;
  }
}
