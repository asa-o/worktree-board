import assert from "node:assert/strict";
import { test } from "node:test";
import { resolve } from "node:path";
import { chromium } from "playwright-core";

test("T01 同梱画面をオフラインで開き、欠番・世代変更・狭幅での入力保持を確認する", async t => {
  const browser = await chromium.launch({ channel: process.env.BOARD_BROWSER ?? "chrome" });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "ja-JP", offline: true });
  page.setDefaultTimeout(5000);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === "https://tauri.localhost" && /^\/(?:assets\/[\w.-]+)?$/.test(url.pathname)) {
      return route.fulfill({ path: resolve("src-tauri/web", url.pathname.slice(1) || "index.html") });
    }
    errors.push("外部通信");
    return route.abort();
  });
  await page.addInitScript(() => {
    const callbacks: ((data: unknown) => void)[] = [];
    const handlers = new Map<string, number>();
    let count = 0;
    Object.assign(window, {
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (data: unknown) => void) => callbacks.push(callback) - 1,
        async invoke(op: string, args: { event: string; handler: number }) {
          if (op === "plugin:event|listen") { handlers.set(args.event, args.handler); return args.handler; }
          if (op === "startup_status") return false;
          if (op !== "list_places" || handlers.size !== 3) throw new Error("呼び出し順");
          count++;
          const row = { projectId: "1", presence: "registered", issues: [], target: "main",
            changes: { tracked: 0, untracked: 0, conflicts: 0 } };
          return { generation: count < 3 ? "a" : "b", sequence: count === 2 ? 4 : 1, git: true,
            node: "24", sqlite: "3", observedAt: "2026-12-30T09:41:25",
            projects: [{ id: "1", name: "旅の手帳", issues: [] }],
            rows: [
              { ...row, id: "2", path: "D:/sample/travel", branch: "main", main: true, integration: "same",
                subject: count === 1 ? "目的地ごとに写真をまとめる" : "走査" + count + " " + "日本語".repeat(30) },
              { ...row, id: "3", path: "D:/sample/travel-route", branch: "feature/route", integration: "outside",
                subject: "旅程を出発時刻で並べ替える", changes: { ...row.changes, tracked: 3, untracked: 1 } },
            ] };
        },
      },
    });
    window.addEventListener("sample", e => {
      const { event, payload } = (e as CustomEvent).detail;
      callbacks[handlers.get(event)!]!({ payload });
    });
  });
  const emit = (event: string, payload: unknown) => page.evaluate(detail =>
    window.dispatchEvent(new CustomEvent("sample", { detail })), { event, payload });
  await page.goto("https://tauri.localhost/");
  await page.getByText("目的地ごとに写真をまとめる").waitFor();
  if (process.env.BOARD_WINDOWS_IMAGES === "1") {
    for (const width of [1050, 390]) {
      await page.setViewportSize({ width, height: width === 1050 ? 720 : 844 });
      await page.screenshot({ path: width === 1050 ? "docs/windows-w0.png" : "docs/windows-w0-narrow.png", fullPage: true });
    }
  }
  const input = page.getByLabel("プロジェクトの追加");
  await input.fill("D:/試験用");
  await emit("places-changed", { generation: "a", sequence: 4, ids: [] });
  await page.getByText("走査2").waitFor();
  await emit("places-changed", { generation: "b", sequence: 1, ids: [] });
  await page.getByText("走査3").waitFor();
  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.equal(await input.inputValue(), "D:/試験用");
  }
  await emit("monitor", "stopped");
  await page.getByText("監視停止", { exact: true }).waitFor();
  assert.equal(await page.locator("article").count(), 0);
  await emit("monitor", "ready");
  await page.getByText("走査4").waitFor();
  assert.equal(await input.inputValue(), "D:/試験用");
  assert.deepEqual(errors, []);
});
