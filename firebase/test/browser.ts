import "./setup.ts";
import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync, randomBytes } from "node:crypto";
import { join } from "node:path";
import { userInfo } from "node:os";
import { chromium, type Page } from "playwright-core";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { serve } from "../../src/board/server.ts";
import { permissionStore } from "../../src/board/permissions.ts";
import { createLab } from "../../src/probe/lab.ts";
import { samples } from "../../test/board-fixture.ts";
import { origin } from "./demo.ts";
import { login } from "./client.ts";

const clientKey = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).publicKey
  .export({ format: "der", type: "spki" }).toString("base64url");

test("T07〜T11・T20〜T21 Chrome と PC の再起動、2タブでの更新保留・再接続、個別取消、ログアウト", async t => {
  await login();
  const lab = createLab();
  const home = userInfo().homedir;
  const file = join(lab.data, "架空.sqlite");
  writeFileSync(file, "");
  const launch = () => chromium.launchPersistentContext(join(process.cwd(), "browser-permit"), {
    channel: "chrome", headless: true, locale: "ja-JP", timeout: 15000, timezoneId: "Asia/Tokyo",
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), APPDATA: join(home, "AppData/Roaming") },
  });
  let browser = await launch();
  let ids: string[] = [], prompts = 0, code = "", pending = "", requests = 0;
  const service = samples(t);
  const start = () => serve(service, 0, undefined, undefined, origin, undefined, {
    store: permissionStore(file, origin, lab.data),
    list(_port, current) { ids = current; },
    prompt(id, number) { pending = id; code = number; prompts++; },
  });
  let server = await start();
  t.after(async () => { await browser.close(); await server.close(); lab.close(); });
  const local = server.origin, port = new URL(local).port;
  const errors: string[] = [];
  function watch(page: Page) {
    page.setDefaultTimeout(15000);
    page.on("pageerror", e => errors.push(e.name));
    page.on("request", r => {
      if (new URL(r.url()).origin !== local) return;
      requests++;
      if (/demo-owner-only|idToken|refreshToken/.test(JSON.stringify(r.headers()) + r.postData())) errors.push("認証情報");
    });
  }
  const page = await browser.newPage();
  watch(page);
  await page.clock.install();
  await page.goto(origin + "/#setup=" + port);
  const popup = page.waitForEvent("popup");
  await page.getByText("Google でログイン").click();
  const picker = await popup;
  await Promise.all([picker.waitForEvent("close", { timeout: 30000 }),
    picker.getByText("demo-owner-only@example.invalid").first().click()]);
  await page.bringToFront();
  await verifySetup(await browser.newPage(), watch);
  await page.bringToFront();
  const dialog = page.getByRole("dialog", { name: "この PC を接続" });
  const connect = dialog.getByRole("button", { name: "起動済みの PC を接続" });
  await connect.waitFor();
  assert.equal(new URL(page.url()).hash, "");
  assert.equal(await dialog.getByLabel("ポート番号").inputValue(), port);
  await dialog.getByLabel("ポート番号").fill("47831");
  await dialog.getByRole("heading", { name: "この PC を接続" }).click();
  for (const width of [320, 390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 960 });
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
    if (width === 390 || width === 1440) await dialog.screenshot({
      path: join(import.meta.dirname, "../../.local/remote", width === 390 ? "browser-narrow.png" : "browser.png"),
    });
  }
  await dialog.getByLabel("ポート番号").fill(port);
  assert.equal(requests, 0);
  server.access!.enable();
  await connect.click();
  const number = page.locator(".pc-code");
  await number.waitFor();
  for (let i = 0; i < 100 && !code; i++) await new Promise(done => setTimeout(done, 20));
  assert.match(code, /^\d{6}$/);
  assert.equal(await number.textContent(), code);
  assert.equal(ids.length, 0);
  server.access!.decide(pending, true);
  const disconnect = (target: Page) => target.frameLocator(".computer-frame").getByRole("button", { name: "切断" });
  await disconnect(page).waitFor();
  assert.equal(ids.length, 1);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("board.pc")), null);
  // 親の時計だけを進め、再承認なしで双方が新しい乱数を使って延長する。
  const renewal = page.waitForRequest(request => request.url() === local + "/pc/start" &&
    request.postDataJSON().purpose === "renew");
  const extended = page.waitForResponse(response => response.url() === local + "/pc/finish");
  await page.clock.fastForward(241_000);
  await renewal;
  assert.ok((await (await extended).json()).receipt);
  assert.equal(prompts, 1);
  await disconnect(page).click();
  await page.locator(".computer-frame").waitFor({ state: "detached" });
  await browser.close();
  await server.close();
  server = await start();
  assert.equal(server.origin, local);
  browser = await launch();
  const open = async () => {
    const tab = await browser.newPage();
    watch(tab);
    await tab.goto(origin);
    await tab.getByRole("button", { name: "この PC", exact: true }).click();
    await disconnect(tab).waitFor();
    return tab;
  };
  // 別の PC を装った応答を受け取ってもブラウザは署名を返さず、API を呼び出さない。
  const fake = await browser.newPage();
  watch(fake);
  let posted = 0;
  fake.on("request", request => {
    if (request.url().startsWith(local + "/api/") || request.url() === local + "/pc/finish") posted++;
  });
  await fake.route(local + "/pc/start", async route => {
    // 別の応答元を模擬する。実サーバーへの再送は行わない。
    await route.fulfill({ json: { ...route.request().postDataJSON(), computer: clientKey(),
      request: randomBytes(32).toString("base64url"), proof: randomBytes(64).toString("base64url") } });
  });
  await fake.goto(origin);
  await fake.getByRole("button", { name: "この PC", exact: true }).click();
  const alert = fake.locator("main.empty:visible [role=alert]");
  assert.match(await alert.innerText(), /接続先を確認できません/);
  assert.equal(posted, 0);
  await fake.close();
  const other = await open();
  const last = await open();
  assert.equal(prompts, 1);
  // T20・T21 一方の未保存メモで2タブとも保留。両方が応答してから同じポートで新規セッションを得る。
  const frame = last.frameLocator(".computer-frame");
  await frame.locator(".rows .row").nth(2).click();
  const selected = await frame.locator(".rows .row").nth(2).getAttribute("id");
  await frame.getByRole("button", { name: "メモ", exact: true }).click();
  const draft = frame.getByLabel("新しいメモ");
  await draft.fill("切り替え前の編集");
  assert.equal(await server.access!.prepare(), false);
  assert.equal(await draft.inputValue(), "切り替え前の編集");
  await frame.getByRole("button", { name: "追加", exact: true }).click();
  await frame.getByText("切り替え前の編集", { exact: true }).waitFor();
  await frame.getByRole("button", { name: "メモを閉じる" }).click();
  assert.equal(await server.access!.prepare(), true);
  const reconnected = [last, other].map(tab => tab.waitForResponse(res =>
    res.url() === local + "/pc/finish" && res.status() === 200, { timeout: 30000 }));
  server.access!.restart();
  await server.close();
  server = await start();
  assert.equal(server.origin, local);
  await Promise.all(reconnected);
  for (const tab of [other, last]) await disconnect(tab).waitFor();
  assert.ok(selected);
  assert.equal(await frame.locator(".rows .row[aria-pressed=true]").getAttribute("id"), selected);
  await frame.getByRole("button", { name: "メモ", exact: true }).click();
  await frame.getByText("切り替え前の編集", { exact: true }).waitFor();
  await frame.getByRole("button", { name: "メモを閉じる" }).click();
  assert.equal(prompts, 1);
  server.access!.revoke(ids[0]!);
  for (const tab of [last, other]) {
    await tab.bringToFront();
    await tab.locator(".computer-frame").waitFor({ state: "detached" });
  }
  assert.equal(ids.length, 0);
  await other.getByRole("button", { name: "再接続" }).click();
  await other.getByText(/このブラウザの許可を確認できません/).waitFor();
  await other.getByRole("button", { name: "接続方法を選ぶ" }).click();
  const options = other.getByRole("dialog");
  await options.getByLabel("ポート番号").fill(port);
  await options.getByLabel("今回だけ接続する").check();
  server.access!.enable();
  await options.getByRole("button", { name: "起動済みの PC を接続" }).click();
  await other.locator(".pc-code").waitFor();
  for (let i = 0; i < 100 && prompts < 2; i++) await new Promise(done => setTimeout(done, 20));
  assert.equal(prompts, 2);
  assert.equal(await other.locator(".pc-code").textContent(), code);
  server.access!.decide(pending, true);
  await disconnect(other).waitFor();
  assert.equal(ids.length, 0);
  await last.bringToFront();
  await last.getByRole("button", { name: "ログアウト" }).click();
  await other.bringToFront();
  await other.locator(".computer-frame").waitFor({ state: "detached" });
  await other.getByText("Google でログイン").waitFor();
  await last.getByText("Google でログイン").waitFor();
  assert.equal(await other.evaluate(() => new Promise<number>((resolve, reject) => {
    const open = indexedDB.open("board.browser");
    open.onsuccess = () => {
      const read = open.result.transaction("permits").objectStore("permits").count();
      read.onsuccess = () => resolve(read.result);
      read.onerror = reject;
      open.result.close();
    };
  })), 0);
  assert.deepEqual(errors, []);
});

async function verifySetup(page: Page, watch: (page: Page) => void) {
  watch(page);
  let downloads = 0, metadata = 0;
  page.on("download", () => { downloads++; });
  const second = existsSync(join(process.cwd(), "hosting/dist/downloads/0.0.2"));
  const installer = "/downloads/" + (second ? "0.0.2" : "0.0.1") + "/WorktreeBoard-x64-setup.exe";
  const sample = join(process.cwd(), "hosting/dist", installer);
  page.on("request", request => {
    if (request.url().endsWith("/updates/stable/latest.json")) metadata++;
  });
  // OS の申告だけを代替して、対象外で配布物まで進めないことを確かめる。
  await page.addInitScript(() => {
    Object.defineProperty(navigator, "userAgentData", { configurable: true, value: {
      platform: "Windows", mobile: false, getHighEntropyValues: async () => ({
        platformVersion: "19.0.0", bitness: "64", architecture: sessionStorage.getItem("sample.arch") ?? "arm",
      }),
    } });
  });
  await page.goto(origin);
  const show = async () => {
    await page.getByRole("link", { name: "共有管理" }).waitFor();
    await page.getByRole("button", { name: /この PC\s*を接続/ }).click();
    await page.getByRole("button", { name: "この PC をセットアップ" }).click();
  };
  await show();
  await page.getByText(/Windows 11 x64 を確認できません/).waitFor();
  await page.getByRole("button", { name: "閲覧を続ける" }).click();
  assert.equal(metadata, 0);
  assert.equal(downloads, 0);
  await page.evaluate(() => sessionStorage.setItem("sample.arch", "x86"));
  await show();
  if (existsSync(sample)) {
    if (second) {
      const latest = await page.request.get(origin + "/updates/stable/latest.json");
      assert.match(latest.headers()["cache-control"] ?? "", /no-cache/);
      assert.equal((await latest.json()).version, "0.0.2");
      const prior = await page.request.get(origin + installer.replace("0.0.2", "0.0.1") + ".sig");
      assert.ok(prior.ok());
    }
    const link = page.getByRole("link", { name: /Windows 版を取得/ });
    await link.waitFor();
    const dialog = page.getByRole("dialog");
    for (const width of [320, 390, 1024, 1440]) {
      await page.setViewportSize({ width, height: 1100 });
      assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
      if (width === 390 || width === 1440) await dialog.screenshot({
        path: join(import.meta.dirname, "../../.local/remote", width === 390 ? "setup-narrow.png" : "setup.png"),
      });
    }
    assert.equal(await link.getAttribute("href"), installer);
    assert.equal(downloads, 0);
    // 200% 相当の CSS 拡大とキーボード操作。実際の OS・ブラウザ倍率は別途 VM で確認する。
    await page.evaluate(() => { document.documentElement.style.zoom = "2"; });
    await link.focus();
    assert.ok(await dialog.evaluate(node => node.scrollWidth <= node.clientWidth));
    assert.ok(await link.evaluate(node => document.activeElement === node &&
      node.getBoundingClientRect().left >= 0 && node.getBoundingClientRect().right <= innerWidth));
    const event = page.waitForEvent("download");
    await page.keyboard.press("Enter");
    const download = await event;
    const copy = await download.path();
    assert.ok(copy && readFileSync(copy).equals(readFileSync(sample)));
    assert.equal(downloads, 1);
    await download.delete();
  } else {
    await page.getByText(/配布情報を確認できません/).waitFor();
    assert.equal(downloads, 0);
  }
  assert.equal(metadata, 1);
  await page.getByRole("button", { name: "閲覧を続ける" }).click();
  assert.equal(await page.locator(".computer-frame").count(), 0);
  await page.close();
}
