import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { chromium } from "playwright-core";
import { fileURLToPath } from "node:url";

test("Windows 画面案で PC の切替・表示範囲・選択と戻り先を確認する", async t => {
  const browser = await chromium.launch({ channel: process.env.BOARD_BROWSER ?? "chrome", headless: true });
  t.after(() => browser.close());
  const page = await browser.newPage({ locale: "ja-JP", offline: true });
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.message));
  page.on("request", r => { if (!r.url().startsWith("file:")) errors.push("外部通信"); });
  page.setDefaultTimeout(4000);
  const root = new URL("../docs/", import.meta.url);
  const row = (id: number) => page.locator('[data-row="' + id + '"]');
  const fits = async (width: number) => {
    assert.equal(await page.evaluate(() => document.documentElement.scrollWidth), width);
    assert.deepEqual(await page.evaluate(() =>
      Array.from(document.querySelectorAll("button, dd, h2, main, aside"))
        .filter(e => e.clientWidth && e.scrollWidth > e.clientWidth + 1)
        .map(e => e.textContent?.trim()).slice(0, 3)), []);
  };
  for (const width of [1440, 1201, 1024, 860, 720, 390, 320]) {
    await page.setViewportSize({ width, height: width === 390 ? 844 : 920 });
    await page.goto(new URL("windows-preview.html", root).href);
    assert.equal(await page.locator(".row").count(), 7);
    assert.equal(await row(7).count(), 0);
    assert.equal(await page.locator("aside").isVisible(), width > 1200);
    await fits(width);
    if (process.env.BOARD_DESIGN_IMAGES === "1" && (width === 1440 || width === 390)) {
      const filename = width === 1440 ? "windows-wide.png" : "windows-narrow.png";
      await page.screenshot({ path: fileURLToPath(new URL(filename, root)), fullPage: true });
    }
    const search = page.getByRole("searchbox");
    await search.fill("旅程");
    assert.equal(await page.locator(".row").count(), 2);
    await page.locator('[data-filter="2"]').click();
    assert.equal(await page.locator(".row").count(), 1);
    await row(3).click();
    assert.match(await page.locator("aside").innerText(), /ノート/);
    assert.equal(await page.locator("#switch, [data-info='報告と引き継ぎ']").count(), 0);
    await page.locator("#tree").click();
    assert.equal(await page.locator(".tree").isVisible(), true);
    await fits(width);
    if (width <= 1200) {
      await page.keyboard.press("Escape");
      assert.equal(await row(3).evaluate(e => e === document.activeElement), true);
      assert.equal(await search.inputValue(), "旅程");
    }
    await page.locator("#home:visible, #all:visible").first().click();
    await row(6).click();
    await page.locator("#read").click();
    assert.match(await page.locator("aside").innerText(), /通信途絶/);
    if (width <= 1200) await page.locator(".back").click();
    await row(0).click();
    await page.locator("#switch").click();
    assert.equal(await page.locator("[data-info='報告と引き継ぎ']").isVisible(), true);
    assert.equal(await page.locator("aside h2").innerText(), "旅程の並べ替え");
    await fits(width);
    if (width <= 1200) await page.locator(".back").click();
    assert.equal(await row(7).isVisible(), true);
    assert.equal(await row(3).count(), 0);
    await search.fill("該当なし");
    assert.equal(await page.locator("aside").isVisible(), false);
    assert.match(await page.locator("#count").innerText(), /ありません/);
  }
  assert.deepEqual(errors, []);
});

test("Windows 画面案で200%拡大とウィンドウ幅変更後も選択を保持する", async () => {
  using profile = mkdtempDisposableSync(join(tmpdir(), "wtb-design-"));
  const defaults = join(profile.path, "Default");
  mkdirSync(defaults);
  writeFileSync(join(defaults, "Preferences"), JSON.stringify({
    partition: { default_zoom_level: { x: Math.log(2) / Math.log(1.2) } },
  }));
  const context = await chromium.launchPersistentContext(profile.path, {
    channel: process.env.BOARD_BROWSER ?? "chrome", headless: true,
    offline: true, viewport: { width: 1440, height: 980 },
  });
  try {
    const page = await context.newPage();
    page.setDefaultTimeout(4000);
    await page.goto(new URL("../docs/windows-preview.html", import.meta.url).href);
    assert.equal(await page.evaluate(() => devicePixelRatio), 2);
    await page.locator("#project").selectOption("2");
    await page.locator('[data-row="1"]').click();
    await page.locator("#tree").click();
    for (const width of [1440, 2600, 780]) {
      await page.setViewportSize({ width, height: 980 });
      await page.waitForFunction(() => document.documentElement.scrollWidth <= window.innerWidth);
      assert.equal(await page.locator(".tree").isVisible(), true);
      assert.equal(await page.locator("aside h2").innerText(), "読書記録のエクスポート");
    }
    await page.locator(".back").click();
    assert.equal(await page.locator("#project").inputValue(), "2");
  } finally {
    await context.close();
  }
});
