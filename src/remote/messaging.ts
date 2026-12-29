import { getMessaging, isSupported, onMessage, onRegistered, register, unregister } from "firebase/messaging";
import { z } from "zod";
import { payload } from "../cloud-contract/push.ts";
import { id } from "../cloud-contract/sync.ts";
import { app, auth, ApiError, request, settings, testing } from "./client.ts";
import { refresh } from "./data.ts";
import { first } from "./seen.ts";

const local = "board.subscription", unconfirmed = "board.removal";
const key = z.strictObject({ id, generation: z.int().positive() });
const result = z.strictObject({ generation: z.int().positive() });
let dispose: (() => void) | undefined;
let instance = 0;
export function current() {
  try { return key.safeParse(JSON.parse(localStorage.getItem(local) ?? "null")).data; }
  catch { return; }
}
export function message() {
  return localStorage.getItem(unconfirmed) ? "通知の解除が未確認です。接続後に通知先を確認してください。" : "";
}
export async function available() {
  return !testing && !!settings.vapidPublicKey && "serviceWorker" in navigator && "Notification" in window &&
    await isSupported().catch(() => false);
}
export async function serviceWorker() {
  if ("serviceWorker" in navigator) {
    await navigator.serviceWorker.register("/sw.js", { type: "module", scope: "/" });
    return navigator.serviceWorker.ready;
  }
}
export async function disable(target: string) {
  const own = current()?.id === target;
  if (own) {
    instance++;
    dispose?.();
    localStorage.removeItem(local);
    localStorage.setItem(unconfirmed, target);
  }
  try {
    if (!navigator.onLine) throw new Error("解除を確認できません");
    await request("subscriptions", { action: "disable", id: target });
    if (localStorage.getItem(unconfirmed) === target) localStorage.removeItem(unconfirmed);
  } finally {
    if (own && await available()) {
      const cleanup = unregister(getMessaging(app)).catch(() => {});
      if (navigator.onLine) await Promise.race([cleanup, new Promise(done => setTimeout(done, 3000))]);
    }
  }
}
export async function connect(name?: string) {
  const saved = current();
  if (!saved && !name) return;
  if (!await available() || Notification.permission !== "granted") {
    if (saved) await disable(saved.id);
    throw new Error();
  }
  const owner = auth.currentUser;
  const worker = await serviceWorker();
  if (!worker || !owner || owner !== auth.currentUser) throw new Error();
  const messaging = getMessaging(app);
  const subscription = saved?.id ?? crypto.randomUUID();
  dispose?.();
  const generation = ++instance;
  await new Promise<void>((resolve, reject) => {
    const timeout = window.setTimeout(() => {
      if (instance === generation) stopListening();
      reject(new Error());
    }, 20000);
    const fail = (e: unknown) => { clearTimeout(timeout); reject(e); };
    let queue = Promise.resolve();
    const off = onRegistered(messaging, fid => {
      queue = queue.then(async () => {
        if (owner !== auth.currentUser || generation !== instance) return;
        const known = current();
        const json = await request("subscriptions", known ?
          { action: "refresh", ...known, fid } : { action: "enable", id: subscription, name, fid });
        if (generation !== instance || owner !== auth.currentUser) return;
        localStorage.setItem(local, JSON.stringify({ id: subscription, ...result.parse(json) }));
        clearTimeout(timeout);
        resolve(); refresh();
      }).catch(e => {
        if (e instanceof ApiError && e.code === 409 && current()?.id === subscription) {
          localStorage.removeItem(local);
          stopListening();
          void unregister(messaging).catch(() => {});
        }
        fail(e);
      });
    });
    const foreground = onMessage(messaging, async m => {
      const data = payload.safeParse(m.data);
      if (!data.success || !current() || !await first(data.data.id)) return;
      window.dispatchEvent(new CustomEvent("board-notice", { detail: data.data.id }));
      refresh();
    });
    dispose = () => { off(); foreground(); clearTimeout(timeout); };
    void register(messaging, { vapidKey: settings.vapidPublicKey, serviceWorkerRegistration: worker }).catch(fail);
  });
}

export function stopListening() {
  instance++;
  dispose?.();
}
