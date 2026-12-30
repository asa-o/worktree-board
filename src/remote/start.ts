import { allowedOrigin, retire } from "./origin.ts";

// 本体の静的 import はしない。PC の接続情報を別のホストへ転送しない。
export function start(title: string) {
  const root = document.getElementById("root")!;
  if (allowedOrigin) {
    document.title = title;
    root.textContent = "本人確認の準備中…";
    return true;
  }
  document.title = root.textContent = "Not Found";
  if (location.hash || location.search) history.replaceState(null, "", location.pathname);
  if ("serviceWorker" in navigator) {
    void navigator.serviceWorker.getRegistration("/").then(registration => {
      if (registration?.active?.scriptURL === location.origin + "/sw.js" && registration.scope === location.origin + "/") {
        return retire(registration);
      }
    }).catch(() => {});
  }
  return false;
}
