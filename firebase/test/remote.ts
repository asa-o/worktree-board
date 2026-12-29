import { chromium } from "playwright-core";
import { userInfo } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { origin } from "./demo.ts";

test("本人用画面は架空のログインを使用。狭幅・広幅で登録画面を開ける", async t => {
  const home = userInfo().homedir;
  // Chrome は Windows の既定プロファイルの場所を照合する。起動先は試験ごとの空の領域だけにする。
  const browser = await chromium.launchPersistentContext(join(process.cwd(), "profile"), {
    channel: "chrome", headless: true, locale: "ja-JP", timeout: 12000,
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), APPDATA: join(home, "AppData/Roaming") },
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.name));
  await page.goto(origin);
  const popup = page.waitForEvent("popup");
  await page.getByText("Google でログイン").click();
  const picker = await popup;
  await picker.getByText("demo-owner-only@example.invalid").first().click();
  await page.getByText("接続と設定", { exact: true }).first().waitFor();
  for (const width of [390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 820 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByLabel("PC の登録情報").fill("不正な入力");
    await page.getByText("登録情報の形式を確認してください。").waitFor();
  }
  assert.deepEqual(errors, []);
});
