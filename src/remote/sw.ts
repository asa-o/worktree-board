import "./click.ts";
import { allowedOrigin, retire } from "./origin.ts";
import { initializeApp } from "firebase/app";
import { getMessaging, onBackgroundMessage } from "firebase/messaging/sw";
import { payload } from "../cloud-contract/push.ts";
import { first } from "./seen.ts";

declare const __BOARD_WEB__: import("firebase/app").FirebaseOptions;
const scope = self as unknown as ServiceWorkerGlobalScope;
if (!allowedOrigin) {
  scope.addEventListener("install", e => e.waitUntil(scope.skipWaiting()));
  scope.addEventListener("activate", e => e.waitUntil(retire(scope.registration)));
} else {
  scope.addEventListener("activate", e => e.waitUntil(scope.clients.claim()));
}
if (allowedOrigin && __BOARD_WEB__.projectId !== "demo-worktree-board" && "PushManager" in scope) {
  const messaging = getMessaging(initializeApp(__BOARD_WEB__));
  onBackgroundMessage(messaging, async message => {
    const data = payload.safeParse(message.data);
    if (!data.success || !await first(data.data.id)) return;
    await scope.registration.showNotification("Worktree Board", {
      body: "確認が必要な作業があります", tag: data.data.id, icon: "/board.svg",
    });
  });
}
