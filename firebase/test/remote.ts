import "./browser.ts";
import { chromium, type Page } from "playwright-core";
import { userInfo } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import { test } from "node:test";
import { origin } from "./demo.ts";
import { call, code, fixture, login } from "./client.ts";
import { example } from "./identity.ts";
import { mkdirSync, writeFileSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { first as firstNotice } from "../../src/remote/seen.ts";
import { samples } from "../../test/board-fixture.ts";
import { serve } from "../../src/board/server.ts";
import { localShare } from "../../src/cloud/local.ts";
import { openBoard } from "../../src/git/database.ts";
import { createLab } from "../../src/probe/lab.ts";

test("Firebase の起動 URL で PC の一覧を開き、共有を切り替えて全 PC と往復する", async t => {
  const home = userInfo().homedir;
  await login();
  const browser = await chromium.launchPersistentContext(join(process.cwd(), "computer"), {
    channel: "chrome", headless: true, locale: "ja-JP", timeout: 15000, timezoneId: "Asia/Tokyo",
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), APPDATA: join(home, "AppData/Roaming") },
  });
  const lab = createLab();
  const path = join(lab.data, "sample.sqlite");
  const source = openBoard(path);
  let stop = async () => {};
  t.after(async () => { await browser.close(); await stop(); source.close(); lab.close(); });
  const service = samples(t, true, source);
  const folder = join(lab.data, "WorktreeBoard/firebase/production");
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, "firebase-target.json"), JSON.stringify({ projectId: "fictional-board", region: "asia-northeast1" }));
  const sharing = localShare(path, service.confirmed, () => ({ close() {}, changed() {} }), lab.data);
  const server = await serve(service, 0, undefined, sharing.api, origin);
  stop = async () => { await server.close(); sharing.close(); };
  const project = service.confirmed().projects[0]!.id;
  const slot = sharing.api({ kind: "prepare", project, allow: [] }).pending!.slots[0]!.slotId;
  const page = await browser.newPage();
  page.setDefaultTimeout(10000);
  const errors: string[] = [];
  page.on("pageerror", e => errors.push(e.name));
  page.on("request", r => {
    if (new URL(r.url()).origin === server.origin) return;
    const body = r.url().split("#")[0] + JSON.stringify(r.headers()) + r.postData();
    if (body.includes(server.token) || body.includes(new URL(server.launch).hash.slice(1)) ||
        body.includes(project) || body.includes("録音中のタイマー")) errors.push("PC の情報が外部へ送信されました");
  });
  await page.goto(server.launch);
  const popup = page.waitForEvent("popup");
  await page.getByText("Google でログイン").click();
  const picker = await popup;
  await picker.bringToFront();
  await picker.waitForLoadState("load");
  await Promise.all([picker.waitForEvent("close", { timeout: 30000 }),
    picker.getByText("demo-owner-only@example.invalid").first().click()]);
  await page.bringToFront();
  const board = page.frameLocator(".computer-frame");
  const toggle = board.getByRole("switch", { name: "この PC のデータ共有" });
  await board.getByRole("button", { name: "共有 オフ" }).click();
  const settings = board.getByRole("dialog");
  assert.equal(sharing.api().bindings[0]?.status, "waiting");
  const open = page.waitForEvent("popup");
  await settings.getByRole("button", { name: "登録と通知の管理画面を開く" }).click();
  const manager = await open;
  await manager.getByLabel("管理用の引換コード").waitFor();
  await manager.close();
  await page.bringToFront();
  await settings.getByText("管理画面で許可済み・送信開始").click();
  await settings.locator('[role=switch][aria-checked=true]').waitFor();
  await settings.getByRole("button", { name: "設定を閉じる" }).click();
  await toggle.waitFor();
  assert.equal(page.url(), origin + "/");
  assert.match((await page.locator(".computer-frame").getAttribute("allow")) ?? "", /\bloopback-network\b/);
  assert.equal(await board.locator(".row").count(), 104);
  const out = join(import.meta.dirname, "../../.local/remote");
  mkdirSync(out, { recursive: true });
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 980 : 850 });
    await toggle.waitFor();
    assert.equal(await board.locator("body").evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (width === 1440) await board.locator(".inspector").getByText("判定根拠").waitFor();
    if (width !== 320) await page.screenshot({ path: join(out, width === 1440 ? "pc.png" : "pc-narrow.png") });
    if (width === 1440) await board.getByRole("button", { name: "詳細を閉じる" }).click();
  }
  assert.equal(await toggle.getAttribute("aria-checked"), "true");
  await toggle.click();
  await board.locator('[role=switch][aria-checked=false]').waitFor();
  assert.equal(sharing.api().bindings[0]?.status, "paused");
  await page.reload();
  await board.locator('[role=switch][aria-checked=false]').waitFor();
  await toggle.click();
  await board.locator('[role=switch][aria-checked=true]').waitFor();
  assert.equal(sharing.api().bindings[0]?.slot, slot);
  await board.getByRole("button", { name: "共有設定", exact: true }).click();
  await settings.getByText("共有を解除", { exact: true }).click();
  await settings.getByText("キャンセル", { exact: true }).click();
  await settings.getByRole("button", { name: "設定を閉じる" }).click();
  await board.getByRole("button", { name: "全 PC" }).click();
  await page.getByRole("button", { name: "ワークツリー" }).waitFor();
  assert.equal(await page.getByRole("switch").count(), 0);
  await page.getByRole("button", { name: "この PC", exact: true }).click();
  await toggle.waitFor();
  // 起動 URL を直接開かなかったタブでも、本人が URL を入力すれば同じ画面に接続できる。
  const viewer = await browser.newPage();
  viewer.setDefaultTimeout(10000);
  await viewer.goto(origin);
  await viewer.getByRole("button", { name: /この PC\s*を接続/ }).click();
  assert.equal(await viewer.locator(".computer-frame").count(), 0);
  await viewer.getByLabel("起動 URL", { exact: true }).fill(server.launch);
  await viewer.getByRole("button", { name: "接続する", exact: true }).click();
  await viewer.frameLocator(".computer-frame").locator('[role=switch][aria-checked=true]').waitFor();
  // PC 再起動後の古い URL と、接続そのものに応答がない場合を区別する。
  await viewer.evaluate(() => {
    const key = "board.pc";
    sessionStorage.setItem(key, sessionStorage.getItem(key)!.replace(/\.[\w-]{43}$/, "." + "x".repeat(43)));
  });
  await viewer.reload();
  await viewer.getByRole("heading", { name: "この起動 URL は使えません" }).waitFor();
  assert.equal(await viewer.evaluate(() => sessionStorage.getItem("board.pc")), null);
  assert.equal(await viewer.locator(".computer-frame").count(), 0);
  for (const width of [1440, 390, 320]) {
    await viewer.setViewportSize({ width, height: 820 });
    assert.equal(await viewer.evaluate(() => document.documentElement.scrollWidth <= innerWidth), true);
    if (width === 390) await viewer.locator("main.empty:visible").screenshot({ path: join(out, "pc-reconnect.png") });
  }
  await viewer.getByRole("button", { name: "起動 URL を入力" }).click();
  await viewer.getByLabel("起動 URL", { exact: true }).fill(server.launch);
  await viewer.route(server.origin + "/pc", route => route.abort(), { times: 1 });
  await viewer.getByRole("button", { name: "接続する", exact: true }).click();
  await viewer.getByRole("button", { name: "再接続", exact: true }).click({ timeout: 15000 });
  await viewer.frameLocator(".computer-frame").locator('[role=switch][aria-checked=true]').waitFor();
  assert.equal(sharing.api().bindings[0]?.status, "active");
  await viewer.close();
  await page.bringToFront();
  await board.getByRole("button", { name: "ログアウト" }).click();
  await page.getByText("Google でログイン").waitFor();
  assert.equal(await page.locator("iframe.computer-frame").count(), 0);
  assert.equal(await page.evaluate(() => sessionStorage.getItem("board.pc") === null), true);
  assert.deepEqual(errors, []);
});

async function verifyLogout(page: Page) {
  const id = randomUUID();
  await page.evaluate(async id => {
    await navigator.serviceWorker.ready;
    localStorage.setItem("board.subscription", JSON.stringify({ id, generation: 1 }));
    Object.defineProperty(PushManager.prototype, "getSubscription", { value: async () => ({
      async unsubscribe() { sessionStorage.setItem("unsubscribed", "yes"); return true; },
    }) });
  }, id);
  await page.getByRole("button", { name: "ログアウト" }).click();
  await page.getByText("Google でログイン").waitFor();
  await page.waitForFunction(() => sessionStorage.getItem("unsubscribed") === "yes");
  assert.deepEqual(await page.evaluate(() => [
    localStorage.getItem("board.subscription"), localStorage.getItem("board.removal"),
  ]), [null, id]);
  assert.equal(await page.locator(".work-row, .detail, .notice").count(), 0);
}

async function verifyViewers(manager: Page, home: string, out: string) {
  const card = manager.getByRole("article", { name: "許可アカウント" });
  const input = card.getByLabel("Google アカウントのメールアドレス");
  const add = card.getByRole("button", { name: "追加" });
  const address = "travel-notebook@example.invalid";
  const remove = card.getByRole("button", { name: address + " の許可を削除" });
  await card.getByText("現在は管理者だけが閲覧できます。").waitFor();
  await input.fill("demo-owner-only@example.invalid");
  await add.click();
  await card.getByText("管理者は追加する必要がありません。").waitFor();
  await input.fill(address);
  manager.once("dialog", dialog => dialog.accept());
  await add.click();
  await card.getByText("初回ログイン待ち").waitFor();
  await input.fill(address.toUpperCase());
  await add.click();
  await card.getByText("すでに許可されています。").waitFor();
  await input.fill("");
  // 管理者とは異なる空のプロファイルで、許可の追加後に初めてログインする。
  await login("travel-notebook");
  const browser = await chromium.launchPersistentContext(join(process.cwd(), "viewer"), {
    channel: "chrome", headless: true, locale: "ja-JP", timeout: 15000,
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), APPDATA: join(home, "AppData/Roaming") },
  });
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(12000);
    await page.goto(origin);
    const popup = page.waitForEvent("popup");
    await page.getByText("Google でログイン").click();
    const picker = await popup;
    await Promise.all([picker.waitForEvent("close", { timeout: 15000 }), picker.getByText(address).first().click()]);
    await page.bringToFront();
    await page.locator(".work-row").filter({ hasText: "地図のラベルを読みやすくする" }).first().waitFor();
    assert.equal(await page.getByRole("link", { name: "共有管理" }).count(), 0);
    await page.getByRole("button", { name: /この PC\s*を接続/ }).click();
    await page.getByLabel("起動 URL", { exact: true }).waitFor();
    assert.equal(await page.getByText("起動済みの PC を接続").count(), 0);
    await page.getByRole("dialog").getByRole("button", { name: "閉じる" }).click();
    const direct = await browser.newPage();
    await direct.goto(origin + "/manage.html");
    await direct.getByText(/共有管理は管理者専用です/).waitFor();
    assert.equal(await direct.locator("form").count(), 0);
    await direct.close();
    await manager.bringToFront();
    await card.getByRole("button", { name: "一覧を再取得" }).click();
    await card.getByText("確認済み", { exact: true }).waitFor();
    const pending = "mobile@example.invalid";
    await input.fill(pending);
    manager.once("dialog", dialog => dialog.accept());
    await add.click();
    await card.getByText("初回ログイン待ち").waitFor();
    for (const width of [1440, 390, 320]) {
      await manager.setViewportSize({ width, height: 840 });
      await manager.evaluate(() => window.scrollTo(0, 0));
      assert.ok(await manager.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (width !== 320) {
        const box = await card.boundingBox();
        assert.ok(box);
        await manager.screenshot({ path: join(out, width === 1440 ? "viewers.png" : "viewers-narrow.png"),
          clip: { x: box.x - 14, y: 0, width: box.width + 28, height: Math.ceil(box.y + box.height + 12) } });
      }
    }
    manager.once("dialog", dialog => dialog.accept());
    await card.getByRole("button", { name: pending + " の許可を削除" }).click();
    await card.getByText("初回ログイン待ち").waitFor({ state: "detached" });
    manager.once("dialog", dialog => dialog.dismiss());
    await remove.click();
    assert.equal(await remove.count(), 1);
    manager.once("dialog", dialog => dialog.accept());
    await remove.click();
    await card.getByText("現在は管理者だけが閲覧できます。").waitFor();
    await page.bringToFront();
    await page.getByRole("button", { name: "再取得", exact: true }).click();
    await page.getByText(/許可された Google アカウントでログインしてください/).waitFor();
    assert.equal(await page.locator(".work-row, .detail, .computer-frame").count(), 0);
  } finally { await browser.close(); }
  await manager.bringToFront();
}

test("管理者と閲覧者の別ブラウザーで追加・同じ作業の閲覧・削除を確認し、狭幅と広幅で管理画面を使う", async t => {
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
  await picker.bringToFront();
  await picker.waitForLoadState("load");
  await Promise.all([picker.waitForEvent("close", { timeout: 30000 }),
    picker.getByText("demo-owner-only@example.invalid").first().click()]);
  await page.bringToFront();
  async function manage() {
    await page.goto(origin + "/manage.html");
    await page.getByLabel("管理用の引換コード").fill(await code());
    assert.equal(await page.getByLabel("PC の登録情報").count(), 0);
    const popup = page.waitForEvent("popup");
    await page.getByText("再認証して管理を開始").click();
    const picker = await popup;
    await Promise.all([picker.waitForEvent("close", { timeout: 15000 }),
      picker.getByText("demo-owner-only@example.invalid").first().click()]);
    await page.bringToFront();
    await page.getByLabel("PC の登録情報").waitFor();
  }
  await manage();
  await page.getByText("この環境では Web Push を利用できません。").waitFor();
  await page.waitForFunction(async () => (await navigator.serviceWorker.getRegistration())?.active?.state === "activated");
  const duplicates = await Promise.all([page.evaluate(firstNotice, "a".repeat(64)), page.evaluate(firstNotice, "a".repeat(64))]);
  assert.equal(duplicates.filter(Boolean).length, 1);
  for (const width of [390, 1024, 1440]) {
    await page.setViewportSize({ width, height: 820 });
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    await page.getByLabel("PC の登録情報").fill("不正な入力");
    await page.getByText("登録情報の形式を確認してください。").waitFor();
  }
  assert.equal(errors.length, 0);
  const token = await login();
  const { groupId } = await (await call(token, "groups", { name: "週末の旅" })).json();
  const pc = fixture(groupId);
  pc.body.name = "書斎";
  pc.body.registration.slots[0]!.fields = ["title", "branch", "next"];
  assert.equal((await call(token, "devices", pc.body)).status, 200);
  const start = new Date().toISOString();
  const rows = ["地図のラベルを読みやすくする", "週末の行き先を保存", "音声メモを検索する", "旅程表の余白を調整", "長い見出しの表示".repeat(9)]
    .map((title, i) => ({ ...example.rows[0], placeId: i ? randomUUID() : example.rows[0].placeId,
      main: i === 2, attention: i === 0 ? "awaiting_review" : null, observedAt: start,
      text: { title, branch: i === 2 ? "main" : "feature/map-" + (i + 1), ...(i === 0 && { next: "狭い画面で文字の重なりを確認" }) },
      task: { ...example.rows[0].task, taskId: i ? randomUUID() : example.rows[0].task.taskId, reportedAt: start,
        stage: i ? "implementing" : "awaiting_review" },
      activity: [{ ...example.rows[0].activity[0], state: i === 1 ? "running" : "stopped", at: start }] }));
  const packet = { ...example, ...pc.base, rows, signals: [{ ...example.signals[0], occurredAt: start }] };
  for (const seq of [1, 2]) assert.equal((await call(pc.secret, "sync", { ...packet, seq })).status, 200);
  const edits: string[] = [];
  let viewing = true;
  page.on("request", r => {
    if (viewing && r.url().includes("/owner/") && r.method() === "POST" && !r.url().endsWith("/v2/queries")) edits.push(r.method());
  });
  await page.goto(origin);
  await page.getByRole("button", { name: "ワークツリー", exact: true }).click();
  await page.getByRole("link", { name: "共有管理" }).waitFor();
  await page.getByRole("button", { name: /この PC\s*を接続/ }).click();
  await page.getByLabel("起動 URL", { exact: true }).fill("https://example.invalid/#pc=1234." + "a".repeat(43));
  await page.getByRole("button", { name: "接続する", exact: true }).click();
  await page.getByText(/このサイト用/).waitFor();
  assert.equal(await page.locator(".computer-frame").count(), 0);
  await page.getByRole("dialog").getByRole("button", { name: "閉じる" }).click();
  await page.getByText("再取得").click();
  const first = page.locator(".work-row").first();
  await first.waitFor();
  const out = join(import.meta.dirname, "../../.local/remote");
  mkdirSync(out, { recursive: true });
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: width === 390 ? 840 : 960 });
    await page.evaluate(() => window.scrollTo(0, 0));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width === 390) await page.screenshot({ path: join(out, "remote-narrow.png") });
    await first.click();
    await page.locator(".detail").waitFor();
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width === 1440) await page.screenshot({ path: join(out, "remote.png") });
    await page.getByText("再取得").click();
    await page.locator(".detail").getByText("地図のラベルを読みやすくする").waitFor();
    await page.getByRole("button", { name: "一覧へ戻る" }).click();
  }
  // 併存する停止済みのセッションは稼働中として強調しない。
  const mixed = { ...rows[1]!, activity: [...rows[1]!.activity, { ...rows[1]!.activity[0]!, state: "stopped" }] };
  assert.equal((await call(pc.secret, "sync", { ...packet, seq: 3, rows: rows.with(1, mixed), signals: [] })).status, 200);
  await page.getByText("再取得").click();
  const badges = page.locator(".work-row").filter({ hasText: "週末の行き先を保存" }).locator(".badges");
  await badges.getByText(/応答終了/).waitFor();
  assert.equal(await badges.locator(".live").count(), 1);
  const notices = await (await call(token, "notices")).json();
  assert.equal(notices.items.length, 1);
  const id = notices.items[0].id;
  await page.goto(origin + "/#/notifications/" + id);
  await page.getByText("現在の作業を見る").click();
  await page.locator(".detail").waitFor();
  await page.getByText("Git ツリー").click();
  await page.getByRole("button", { name: "一覧へ戻る" }).click();
  await page.waitForFunction(id => document.activeElement?.id === "current-" + id, id);
  assert.equal((await (await call(token, "summary")).json()).unread, 1);
  await page.getByText("通知一覧へ").click();
  await page.getByText("未読のみ").click();
  await page.locator(".notice").click();
  await page.getByText("現在の作業を見る").waitFor();
  await page.getByText("通知一覧へ").click();
  await page.waitForFunction(id => document.activeElement?.id === "notice-" + id, id);
  assert.equal(await page.getByText("未読のみ").getAttribute("aria-pressed"), "true");
  await browser.setOffline(true);
  await page.getByText(/閲覧端末がオフライン/).waitFor();
  await browser.setOffline(false);
  const profile = join(process.cwd(), "zoom");
  mkdirSync(join(profile, "Default"), { recursive: true });
  writeFileSync(join(profile, "Default/Preferences"), JSON.stringify({
    partition: { default_zoom_level: { x: Math.log(2) / Math.log(1.2) } },
  }));
  const large = await chromium.launchPersistentContext(profile, {
    channel: "chrome", headless: true, timeout: 12000, viewport: { width: 1440, height: 980 },
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), APPDATA: join(home, "AppData/Roaming") },
  });
  t.after(() => large.close());
  const second = await large.newPage();
  second.setDefaultTimeout(8000);
  await second.goto(origin + "/#/notifications/" + id);
  assert.equal(await second.evaluate(() => devicePixelRatio), 2);
  const results: number[] = [];
  second.on("response", response => {
    if (response.url().includes("/owner/v1/")) results.push(response.status());
  });
  second.on("pageerror", e => errors.push(e.name));
  const auth = second.waitForEvent("popup");
  await second.getByText("Google でログイン").click();
  const choice = await auth;
  try {
    // 認証の転送が完了する前にポップアップを背面に追いやらない。
    await Promise.all([choice.waitForEvent("close", { timeout: 15000 }),
      choice.getByText("demo-owner-only@example.invalid").first().click()]);
    await second.bringToFront();
    await second.getByRole("button", { name: "ログアウト" }).waitFor();
    await second.getByText("通知履歴").waitFor();
    await second.getByText("現在の作業を見る").click();
  } catch (error) {
    console.log("再認証後の表示", results, errors, await second.evaluate(() => ({
      hidden: document.hidden, target: location.hash.startsWith("#/notifications/"),
      headers: Array.from(document.querySelectorAll("h2, [role=alert]"), e => e.textContent),
    })));
    throw error;
  }
  await second.locator(".detail").waitFor();
  assert.ok(await second.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  await verifyLogout(second);
  const browserId = randomUUID();
  const device = { action: "enable", id: browserId, name: "持ち歩き用", fid: "e" + "a".repeat(21) };
  assert.equal((await call(token, "subscriptions", device)).status, 200);
  await page.bringToFront();
  assert.deepEqual(edits, []);
  viewing = false;
  await manage();
  await verifyViewers(page, home, out);
  await page.getByText("通知する種類・対象と休止時間").click();
  for (const width of [1024, 390]) {
    await page.setViewportSize({ width, height: 840 });
    await page.getByText("持ち歩き用", { exact: true }).evaluate(node => node.scrollIntoView({ block: "start" }));
    assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
    if (width === 390) await page.screenshot({ path: join(out, "notifications.png") });
  }
  page.once("dialog", d => d.accept());
  await page.getByText("通知先を解除").click();
  await page.getByText("通知先を解除").waitFor({ state: "detached" });
  await call(token, "revoke", { deviceId: pc.deviceId });
  assert.equal((await (await call(token, "notices?id=" + id)).json()).items.length, 0);
  await verifyLogout(page);
  await page.goto(origin);
  await page.getByText("Google でログイン").waitFor();
  assert.deepEqual(errors, []);
});
