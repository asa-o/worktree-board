/// <reference lib="webworker" />
import { allowedOrigin } from "./origin.ts";
const scope = self as unknown as ServiceWorkerGlobalScope;
scope.addEventListener("notificationclick", event => {
  event.stopImmediatePropagation();
  event.notification.close();
  if (!allowedOrigin) return;
  const id = event.notification.tag;
  if (!/^[a-f0-9]{64}$/.test(id)) return;
  const url = new URL("/#/notifications/" + id, scope.location.origin);
  event.waitUntil((async () => {
    const windows = await scope.clients.matchAll({ type: "window", includeUncontrolled: true });
    const client = windows.find(w => new URL(w.url).origin === url.origin && new URL(w.url).pathname === "/");
    if (client) {
      await client.focus();
      client.postMessage({ v: "1", id });
    } else await scope.clients.openWindow(url.href);
  })());
});
export {};
