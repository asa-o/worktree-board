// 配備設定からビルド時に決まる。公開設定の取得や Firebase の初期化より先に照合する。
declare const __BOARD_ORIGIN__: string;
export const allowedOrigin = location.origin === __BOARD_ORIGIN__;

// 旧ドメインの通知が、切り替え後もバックグラウンドで動き続けるのを防ぐ。
export async function retire(registration: ServiceWorkerRegistration) {
  const push = registration.pushManager?.getSubscription().then(sub => sub?.unsubscribe());
  const notices = registration.getNotifications?.().then(list => list.forEach(n => n.close()));
  await Promise.allSettled([push, notices, registration.unregister()]);
}
