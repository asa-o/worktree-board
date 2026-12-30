import assert from "node:assert/strict";
import { join } from "node:path";
import { chromium } from "playwright-core";

// 同じ配備物を架空の各 URL に割り当てる。認証サービスや実サイトには接続しない。
export async function checkDomain(dist: string) {
  const site = "https://board.example.com";
  const hosts = [site, "https://fictional-board.web.app", "https://fictional-board.firebaseapp.com",
    "https://fictional-board--preview.web.app", "https://other.example.com", site + ".invalid", site + ":444",
    "http://board.example.com"];
  const browser = await chromium.launch({ channel: "chrome", headless: true });
  try {
    for (const host of hosts) {
      const context = await browser.newContext({ serviceWorkers: "block" });
      let hits: string[] = [];
      await context.route("**/*", route => {
        const url = new URL(route.request().url());
        const path = url.pathname;
        hits.push(url.origin === host ? path : "外部通信");
        if (url.origin !== host || !/^\/(?:assets\/)?[\w.-]*$/.test(path)) return route.abort();
        return route.fulfill({ path: join(dist, path === "/" ? "index.html" : path) });
      });
      await context.addInitScript(() => {
        const mark = (key: string) => { document.documentElement?.setAttribute("data-" + key, "yes"); };
        const registration = {
          scope: location.origin + "/", active: { scriptURL: location.origin + "/sw.js" },
          pushManager: { getSubscription: async () => ({ unsubscribe: async () => mark("unsubscribe") }) },
          unregister: async () => mark("unregister"),
          getNotifications: async () => [{ close: () => mark("closed") }],
        };
        Object.defineProperty(navigator, "serviceWorker", { value: {
          register: async () => mark("register"), getRegistration: async () => registration, addEventListener() {},
        } });
      });
      for (const path of ["/", "/index.html", "/manage.html"]) {
        hits = [];
        const page = await context.newPage();
        page.setDefaultTimeout(7000);
        await page.setViewportSize({ width: path === "/" ? 1280 : 360, height: 800 });
        await page.goto(host + path + "?from=check#pc=10000." + "x".repeat(43));
        const login = page.getByRole("button", { name: "Google でログイン" });
        if (host === site) {
          await login.waitFor();
          assert.ok(hits.includes("/board-config.json"));
          assert.equal(await page.locator("html[data-unregister]").count(), 0);
          if (path !== "/manage.html") {
            assert.equal(await page.locator('link[rel="manifest"]').count(), 1);
            assert.equal(await page.locator("html[data-register]").count(), 1);
          }
        } else {
          await page.getByText("Not Found", { exact: true }).waitFor();
          assert.equal(await page.locator("body").innerText(), "Not Found");
          assert.equal(page.url(), host + path);
          assert.equal(await login.count(), 0);
          assert.equal(await page.locator('iframe, link[rel="manifest"], html[data-register]').count(), 0);
          if (host.startsWith("https:")) {
            assert.equal(await page.locator("html[data-unregister][data-unsubscribe][data-closed]").count(), 1);
          }
          // 公開設定、API、通知、PC、画面本体の CSS には進まない。
          assert.ok(hits.every(p => p === path || /^\/assets\/[\w-]+\.js$/.test(p)), hits.join(", "));
        }
        await page.close();
      }
      await context.close();
    }
  } finally { await browser.close(); }
}
