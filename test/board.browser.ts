import assert from "node:assert/strict";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chromium, type Page } from "playwright-core";
import { receive } from "../src/activity/receive.ts";
import { publish } from "../src/activity/files.ts";
import { serve } from "../src/board/server.ts";
import { boardService, type BoardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { createLab } from "../src/probe/lab.ts";
import { keyword, samples } from "./board-fixture.ts";
import { gitLab } from "./git-lab.ts";
import { graphSample } from "./graph-fixture.ts";

async function browser(t: TestContext, service: BoardService, zoom = 1) {
  const lab = createLab();
  const profile = join(lab.data, "browser");
  mkdirSync(join(profile, "Default"), { recursive: true });
  // 既存のユーザープロファイルには触れず、Chromium 自身のページ倍率を変更する。
  writeFileSync(join(profile, "Default", "Preferences"), JSON.stringify({
    partition: { default_zoom_level: { x: Math.log(zoom) / Math.log(1.2) } },
  }));
  const server = await serve(service, 0);
  const context = await chromium.launchPersistentContext(profile, {
    channel: process.env.BOARD_BROWSER ?? "chrome", headless: true, timeout: 12000,
    viewport: { width: 1440, height: 980 }, timezoneId: "Asia/Tokyo", locale: "ja-JP",
  }).catch(async error => { await server.close(); lab.close(); throw error; });
  const errors: string[] = [];
  t.after(async () => {
    await context.close();
    await server.close();
    lab.close();
    assert.deepEqual(errors, []);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", e => errors.push(e.message));
  await page.goto(server.origin + "/#" + server.token);
  await page.getByRole("searchbox").waitFor();
  assert.equal(page.url(), server.origin + "/");
  assert.equal(await page.evaluate(() => devicePixelRatio), zoom);
  return page;
}

async function checkWidths(page: Page) {
  const failures = await page.evaluate(() => [...document.querySelectorAll(
    "html, body, nav, main, .metrics, .row, .inspector, .feature, .grid, .controls, .copy, .settings, .branch, .comparison, .session, .diagnosis, .activity, .progress, .commands, .report-form, .report-history, .commit-line, .commit-parent"
  )].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.tagName));
  assert.deepEqual(failures, []);
}

async function capture(page: Page, label: string) {
  if (!process.env.BOARD_CAPTURE) return;
  mkdirSync(".local/screens", { recursive: true });
  await page.screenshot({ path: ".local/screens/" + label + ".png" });
}

test("Git 履歴を広幅・狭幅で開き、分岐、参照、親への移動と元の一覧の絞り込みを確認する", async t => {
  const service = samples(t, true);
  const travel = service.list(false).projects.find(p => p.name === "旅の手帳")!;
  const sample = graphSample();
  const page = await browser(t, { ...service, commits: async id => {
    if (id === travel.id) return sample;
    return { ...sample, commits: [] };
  } });
  await page.locator(".projects").getByText(travel.name).click();
  await page.getByRole("searchbox").fill("地図");
  const count = await page.locator(".row").count();
  await page.getByRole("button", { name: "Git 履歴" }).click();
  const lines = page.locator(".commit-line");
  const detail = page.getByLabel("コミットの詳細", { exact: true });
  await lines.first().waitFor();
  assert.equal(await lines.count(), sample.commits.length);
  assert.equal(await page.locator(".commit-list svg g").count(), 5);
  assert.equal(await lines.first().locator(".commit-ref").count(), 2);
  assert.match(await detail.innerText(), /マージコミット/);
  assert.match(await detail.innerText(), /origin\/main/);
  await checkWidths(page);
  await capture(page, "git-wide");
  await detail.getByRole("button", { name: sample.commits[1]!.subject! }).click();
  assert.equal(await lines.nth(1).getAttribute("aria-pressed"), "true");
  await page.keyboard.press("Escape");
  await detail.waitFor({ state: "hidden" });
  for (const width of [1024, 880, 540, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await checkWidths(page);
    if (width === 390) {
      await page.locator("h1").click();
      await capture(page, "git-narrow");
    }
    await lines.first().focus();
    await page.keyboard.press("ArrowDown");
    await page.keyboard.press("Enter");
    await detail.getByText(sample.commits[1]!.subject!, { exact: true }).waitFor();
    await checkWidths(page);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".commit-line:focus");
    assert.ok(await lines.nth(1).evaluate(el => el.matches(":focus")));
  }
  const project = page.getByLabel("プロジェクト", { exact: true });
  await project.selectOption({ label: "本棚" });
  await page.getByText("コミットはまだありません").waitFor();
  assert.equal(await lines.count(), 0);
  await project.selectOption({ label: travel.name });
  await lines.first().waitFor();
  await page.getByRole("button", { name: "ワークツリー" }).click();
  assert.equal(await page.getByRole("searchbox").inputValue(), "地図");
  assert.equal(await project.inputValue(), travel.id);
  assert.equal(await page.locator(".row").count(), count);
});

test("Git 履歴の続きを取得し、参照が変われば混ぜずに再取得する。200%でも件名と参照を読める", async t => {
  const service = samples(t);
  const data = graphSample();
  const title = "既定の表示順と日付の並びを見直す".repeat(12);
  const branch = "feature/" + "travel-map-".repeat(20);
  const first = data.commits[0]!;
  first.subject = title;
  first.refs[1]!.name = branch;
  let version = "a";
  const page = await browser(t, { ...service, commits: async (_, offset = 0) => ({
    ...data, version, commits: data.commits.slice(offset, offset + 20), more: !offset,
  }) }, 2);
  await page.setViewportSize({ width: 390, height: 980 });
  await page.getByRole("button", { name: "Git 履歴" }).click();
  const more = page.getByRole("button", { name: "さらに古いコミットを表示" });
  const rows = page.locator(".commit-line");
  await more.waitFor();
  await checkWidths(page);
  await rows.first().click();
  const dialog = page.getByRole("dialog");
  assert.equal(await dialog.locator("h2").innerText(), title);
  await dialog.getByText(branch, { exact: true }).waitFor();
  await checkWidths(page);
  await page.keyboard.press("Escape");
  version = "b";
  await more.click();
  await page.getByRole("alert").filter({ hasText: /履歴が変わりました/ }).waitFor();
  assert.equal(await rows.count(), 20);
  await page.getByRole("button", { name: "再取得" }).click();
  await page.getByRole("alert").waitFor({ state: "hidden" });
  await more.click();
  await more.waitFor({ state: "detached" });
  assert.equal(await rows.count(), 33);
  await checkWidths(page);
});

test("実際の一時 Git でマージ後の履歴、再取得、登録解除後の空表示を確認する", async t => {
  const { main, linked, db, run, git, configs, commit } = gitLab(t);
  commit(linked, "訪問.txt", "訪問日を追加");
  git(main, "merge", "--no-ff", "-m", "訪問日を取り込む", "probe");
  const config = settings();
  config.save(configs({}));
  const service = boardService(db, config, run);
  await service.rescan({});
  const page = await browser(t, service);
  await page.getByRole("button", { name: "Git 履歴" }).click();
  await page.locator(".commit-line").getByText("訪問日を取り込む").waitFor();
  assert.equal(await page.locator(".commit-parent").count(), 2);
  commit(main, "予定.txt", "予定を追加");
  await page.getByRole("button", { name: "再取得" }).click();
  await page.locator(".commit-line").getByText("試験 予定を追加").waitFor();
  assert.equal(await page.locator(".commit-line").count(), 4);
  await service.configure(service.list(false).projects[0]!.id, { monitoring: false });
  await page.getByText("登録中のプロジェクトはありません").waitFor();
  assert.equal(await page.locator(".commit-line").count(), 0);
});

test("プロジェクトの追加は専用の登録画面、設定は選択中のプロジェクトから開く", async t => {
  const page = await browser(t, samples(t, true));
  await page.getByRole("button", { name: "詳細を閉じる" }).click();
  await page.locator(".projects button").filter({ hasText: "本棚" }).click();
  for (const width of [1440, 780, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await page.getByRole("button", { name: "プロジェクトを追加" }).click();
    const add = page.getByRole("dialog", { name: "プロジェクトを登録" });
    assert.equal(await add.getByLabel(/絶対パス/).inputValue(), "");
    assert.equal(await add.getByRole("combobox", { name: "操作するプロジェクト" }).count(), 0);
    assert.equal(await add.getByText("登録を解除…").count(), 0);
    await checkWidths(page);
    if (width === 1440 || width === 390) await capture(page, "register-" + width);
    await page.keyboard.press("Escape");
    await page.getByRole("button", { name: "プロジェクト設定" }).click();
    const settings = page.getByRole("dialog", { name: "プロジェクト設定" });
    assert.equal(await settings.getByLabel("表示名").inputValue(), "本棚");
    assert.equal(await settings.getByLabel(/既定の比較先/).inputValue(), "develop");
    assert.equal(await settings.getByLabel(/絶対パス/).count(), 0);
    assert.equal(await settings.getByText("登録して走査").count(), 0);
    if (width === 1440 || width === 390) await capture(page, "settings-" + width);
    await settings.getByLabel("操作するプロジェクト").selectOption({ label: "音声メモ" });
    assert.equal(await settings.getByLabel("表示名").inputValue(), "音声メモ");
    await checkWidths(page);
    await page.keyboard.press("Escape");
  }
});

test("フォルダの選択でパスだけを反映し、キャンセルや失敗でも手入力と下書きを保つ", async t => {
  const { main, db, run } = gitLab(t);
  let calls = 0;
  const service = boardService(db, settings(), run, { pickFolder: async () => {
    if (++calls === 1) return null;
    if (calls === 2) throw new Error("開けない");
    return main;
  } });
  const page = await browser(t, service);
  await page.getByRole("button", { name: "プロジェクトを追加" }).click();
  const dialog = page.getByRole("dialog");
  const path = dialog.getByLabel(/絶対パス/);
  const pick = dialog.getByRole("button", { name: "フォルダを選択" });
  await path.fill("入力中");
  await dialog.getByLabel(/表示名/).fill("旅の手帳");
  await dialog.getByLabel(/既定の比較先/).fill("main");
  await pick.click();
  await pick.waitFor();
  assert.equal(await path.inputValue(), "入力中");
  await pick.click();
  await dialog.getByText(/直接入力/).waitFor();
  assert.equal(await path.inputValue(), "入力中");
  assert.ok(await path.isEditable());
  await page.setViewportSize({ width: 390, height: 840 });
  await checkWidths(page);
  await pick.click();
  await pick.waitFor();
  assert.equal(await path.inputValue(), main);
  assert.equal(await dialog.getByLabel(/表示名/).inputValue(), "旅の手帳");
  assert.equal(await dialog.getByLabel(/既定の比較先/).inputValue(), "main");
  assert.equal(service.list(false).projects.length, 0);
  await dialog.getByRole("button", { name: "登録して走査" }).click();
  await dialog.waitFor({ state: "hidden" });
  assert.equal(service.list(false).projects[0]?.name, "旅の手帳");
});

test("未登録の3項目と編集内容を保存データの往復で失わず、登録成功と明示クリアで空にする", async t => {
  const { main, run, db } = gitLab(t);
  const service = boardService(db, settings(), run);
  const page = await browser(t, service);
  const dialog = page.getByRole("dialog");
  const add = page.getByRole("button", { name: "プロジェクトを追加" });
  const settingsButton = page.getByRole("button", { name: "プロジェクト設定" });
  const storage = dialog.getByRole("button", { name: "保存データ" });
  const path = dialog.getByLabel(/絶対パス/);
  const name = dialog.getByLabel(/表示名/);
  const target = dialog.getByLabel(/既定の比較先/);
  const values = () => Promise.all([path, name, target].map(input => input.inputValue()));
  await page.setViewportSize({ width: 390, height: 840 });
  await add.click();
  await path.fill(main);
  await name.fill("週末の日記");
  await target.fill("main");
  await page.keyboard.press("Escape");
  await settingsButton.click();
  await storage.click();
  await dialog.getByRole("button", { name: "設定を閉じる" }).click();
  assert.equal(service.list(false).projects.length, 0);
  assert.equal(await page.evaluate(() => JSON.stringify([localStorage, sessionStorage]).includes("週末の日記")), false);
  await add.click();
  assert.deepEqual(await values(), [main, "週末の日記", "main"]);
  await dialog.getByRole("button", { name: "登録して走査" }).click();
  await dialog.waitFor({ state: "hidden" });
  await add.click();
  assert.deepEqual(await values(), ["", "", ""]);
  await path.fill(main);
  await dialog.getByRole("button", { name: "登録して走査" }).click();
  await dialog.getByRole("alert").waitFor();
  assert.equal(await path.inputValue(), main);
  await dialog.getByRole("button", { name: "入力をクリア" }).click();
  assert.deepEqual(await values(), ["", "", ""]);
  await page.keyboard.press("Escape");
  await settingsButton.click();
  await name.fill("変更中");
  await target.fill("develop");
  await storage.click();
  await dialog.getByRole("button", { name: "登録済み" }).click();
  assert.equal(await name.inputValue(), "変更中");
  assert.equal(await target.inputValue(), "develop");
  assert.equal(service.list(false).projects[0]?.name, "週末の日記");
});

test("U1 100件・狭幅・広幅で検索、マウス選択、キーボード開閉、終了履歴を確認する", async t => {
  const page = await browser(t, samples(t, true));
  const search = page.getByRole("searchbox");
  const rows = page.locator(".row");
  const close = page.getByRole("button", { name: "詳細を閉じる" });
  const detail = page.locator(".inspector");
  await detail.getByText("判定根拠").waitFor();
  assert.equal(await rows.count(), 100);
  await detail.getByText("端末を再起動した後の表示順", { exact: true }).first().waitFor();
  assert.equal(await page.locator(".metrics b").nth(3).innerText(), "2");
  await checkWidths(page);
  await capture(page, "wide");
  await detail.getByText("2 セッション").waitFor();
  await detail.getByText(/承認の判断/).waitFor();
  await close.click();
  await search.fill("本棚の並び順を記憶");
  assert.equal(await rows.count(), 1);
  await search.fill("地図の変更を取り込む");
  assert.equal(await rows.count(), 1);
  await search.fill("detached HEAD");
  await rows.first().click();
  await detail.getByText("ローカルの枝・タグから到達不可").waitFor();
  await close.click();
  await search.clear();
  await page.locator(".projects button").filter({ hasText: "音声メモ" }).click();
  assert.equal(await rows.count(), 25);
  await rows.first().focus();
  await page.keyboard.press("ArrowDown");
  assert.ok(await rows.nth(1).evaluate(el => el.matches(":focus")));
  await search.fill(keyword);
  assert.equal(await rows.count(), 1);
  await rows.first().click();
  await detail.getByText("先端が未包含").waitFor();
  assert.match(await detail.innerText(), /main/);
  assert.match(await detail.innerText(), /未追跡\s*1項目/);
  await checkWidths(page);
  await search.fill("存在しない文字列");
  await detail.getByText(/表示条件から外れています/).waitFor();
  await search.fill(keyword);
  await close.click();
  await page.waitForSelector(".row:focus");
  await page.reload();
  await page.getByRole("searchbox").waitFor();
  assert.equal(await search.inputValue(), keyword);
  await close.click();

  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await checkWidths(page);
    await page.getByRole("button", { name: "連携診断" }).click();
    const diagnosis = page.getByRole("dialog", { name: "連携診断" });
    assert.match(await diagnosis.innerText(), /受信あり/);
    await checkWidths(page);
    await page.keyboard.press("Escape");
    if (width === 390) await capture(page, "narrow");
    if (width === 1024) await capture(page, "tablet");
    await rows.first().focus();
    await page.keyboard.press("Enter");
    const container = width < 1201 ? "dialog[open] .inspector" : "aside.inspector";
    await page.locator(container).getByText("判定根拠").waitFor();
    await checkWidths(page);
    assert.equal(await page.locator("dialog[open]").count(), width < 1201 ? 1 : 0);
    if (width === 390) await capture(page, "drawer");
    await page.keyboard.press("Escape");
    await detail.waitFor({ state: "hidden" });
    await page.waitForSelector(".row:focus");
    await rows.first().click();
    await close.click();
    await page.waitForSelector(".row:focus");
  }
  await page.setViewportSize({ width: 390, height: 840 });
  await page.getByLabel("プロジェクト", { exact: true }).selectOption("");
  await page.locator(".switch").getByText("作業履歴").click();
  await search.fill("配色を見直す");
  await rows.first().click();
  await detail.getByText(/登録終了　/).waitFor();
  await detail.getByText("祖先").waitFor();
  await checkWidths(page);
});

test("履歴画面は登録終了前の記録と、現在の比較先での再照合を区別する", async t => {
  const { main, linked, check, git, db, configs, run, commit } = gitLab(t);
  commit(linked, "変更.txt", "表示範囲を記憶する");
  await check();
  git(main, "worktree", "remove", linked);
  await check({}, { seconds: 1 });
  await check({}, { seconds: 31 });
  git(main, "merge", "--ff-only", "probe");
  const config = settings();
  config.save(configs({}, { path: join(main, "存在しない場所") }));
  const service = boardService(db, config, run);
  await service.rescan({});
  const page = await browser(t, service);
  await page.getByText(/一部取得不可/).waitFor();
  await page.locator(".switch").getByText("作業履歴").click();
  await page.getByRole("searchbox").fill("表示範囲");
  await page.locator(".row").click();
  const detail = page.locator(".inspector");
  await detail.getByText("現在の比較先と再照合").click();
  await detail.getByText("再照合 ・ 比較先と同じ").waitFor();
  await detail.getByText("先端が未包含").waitFor();
  assert.match(await page.locator(".row").innerText(), /履歴外/);
});

test("U1 ブラウザの表示倍率200%で長い日本語と詳細を表示し、元の行へ戻る", async t => {
  const page = await browser(t, samples(t, true), 2);
  await page.getByRole("searchbox").fill(keyword);
  for (const width of [1440, 1024, 390]) {
    await page.setViewportSize({ width, height: 980 });
    assert.equal(await page.evaluate(() => innerWidth), width / 2);
    await checkWidths(page);
    await page.getByRole("button", { name: "連携診断" }).click();
    await checkWidths(page);
    await page.keyboard.press("Escape");
    await page.locator(".row").click();
    await page.locator(".inspector").getByText("判定根拠").waitFor();
    await checkWidths(page);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".row:focus");
  }
});

test("U2 稼働の差分だけを取得し、承認・停止・切断中の再開後も絞り込みと選択を保つ", async t => {
  const { data, cwd, db, configs, run } = gitLab(t);
  const config = settings();
  config.save(configs({}));
  const root = join(data, "連携");
  const service = boardService(db, config, run, { root });
  await service.rescan({});
  const page = await browser(t, service);
  const search = page.getByRole("searchbox");
  const rows = page.locator(".row");
  const detail = page.locator(".inspector");
  await detail.getByText("判定根拠").waitFor();
  const id = await rows.first().getAttribute("id");
  const requests: string[] = [];
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  const send = async (name: string, turn = "t1") => {
    const event = await receive(root, "codex", {
      hook_event_name: name, cwd, turn_id: turn, session_id: "demo", prompt: "token=secret-example",
    });
    assert.ok(event);
    service.tick();
  };
  await send("UserPromptSubmit");
  await rows.getByText("処理中").waitFor();
  await page.getByLabel("担当", { exact: true }).selectOption("codex");
  await page.locator(".metrics").getByText("稼働中").click();
  await search.focus();
  await send("PermissionRequest");
  await detail.getByText(/承認の判断/).waitFor();
  assert.equal(await rows.count(), 1);
  assert.ok(requests.includes("/api/worktrees/" + id));
  assert.equal(requests.includes("/api/overview"), false);
  await send("Stop");
  await detail.getByText(/表示条件から外れています/).waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(await page.locator(".metrics b").nth(2).innerText(), "0");
  await page.context().setOffline(true);
  await page.getByText(/更新通知に再接続中/).waitFor();
  await send("UserPromptSubmit", "t2");
  await page.context().setOffline(false);
  await rows.getByText("処理中").waitFor({ timeout: 12000 });
  assert.ok(requests.includes("/api/overview"));
  assert.equal(await page.locator(".row[aria-pressed=true]").getAttribute("id"), id);
  assert.equal(await rows.count(), 1);
  assert.ok(await search.evaluate(el => el.matches(":focus")));
  assert.doesNotMatch(await page.locator("body").innerText(), /secret-example/);
  await checkWidths(page);
});

test("U2 一時 Git の登録、比較先設定、絞り込み中の再取得、SSE 切断と再接続、監視停止", async t => {
  const { main, linked, run, db, git, commit } = gitLab(t);
  const service = boardService(db, settings(), run);
  const page = await browser(t, service);
  const close = page.getByRole("button", { name: "詳細を閉じる" });
  const search = page.getByRole("searchbox");
  const rows = page.locator(".row");
  const detail = page.locator(".inspector");
  await page.getByRole("button", { name: "プロジェクトを登録" }).click();
  await page.getByLabel("信頼するローカルリポジトリの絶対パス").fill(main);
  await page.getByLabel("表示名").fill("手帳");
  await page.getByLabel(/既定の比較先/).fill("main");
  await page.getByRole("button", { name: "登録して走査" }).click();
  await page.locator("button.row").first().waitFor();
  assert.equal(await rows.count(), 1);
  await rows.first().click();
  await detail.getByText("同じ先端", { exact: true }).waitFor();
  git(main, "branch", "develop");
  await detail.getByText("比較先を変更").click();
  await detail.getByLabel("この作業場所の比較先").fill("develop");
  await detail.getByText("保存して再取得").click();
  await detail.getByText("保存しました。").waitFor();
  await rows.getByText("develop").waitFor();
  await search.fill("probe");
  const id = await rows.first().getAttribute("id");
  await page.getByLabel("変更の有無").selectOption({ label: "変更なし" });
  writeFileSync(join(linked, "試験.txt"), "試験");
  await page.locator(".actions").getByText("再取得", { exact: true }).click();
  await detail.getByText(/表示条件から外れています/).waitFor();
  assert.equal(await rows.count(), 0);
  assert.equal(await page.locator(".metrics b").first().innerText(), "0");
  await detail.getByText("変更あり 1件", { exact: true }).waitFor();
  await search.focus();
  await page.context().setOffline(true);
  await page.getByText(/更新通知に再接続中/).waitFor();
  commit(linked, "試験.txt", "駅を検索");
  await service.rescan({});
  await page.context().setOffline(false);
  await rows.first().waitFor({ timeout: 12000 });
  await detail.getByText("試験 駅を検索").waitFor();
  assert.ok(await search.evaluate(el => el.matches(":focus")));
  assert.equal(await page.locator(".row[aria-pressed=true]").getAttribute("id"), id);
  assert.equal(await rows.count(), 1);
  assert.equal(await page.locator(".metrics b").first().innerText(), "1");
  await close.click();
  await page.getByRole("button", { name: "プロジェクト設定" }).click();
  await page.getByLabel("表示名").fill("手帳・改");
  await page.getByRole("button", { name: "保存して再取得" }).click();
  await page.locator(".projects").getByText("手帳・改").waitFor();
  await page.getByRole("button", { name: "プロジェクト設定" }).click();
  await page.getByLabel("操作するプロジェクト").selectOption({ label: "手帳・改" });
  await page.getByText("登録を解除…").click();
  await page.getByText("登録を解除する").click();
  await page.getByText("プロジェクトを登録しましょう").waitFor();
  await page.locator(".switch").getByText("作業履歴").click();
  await rows.first().waitFor();
  assert.equal(await rows.count(), 1);
  await rows.first().click();
  await detail.getByText("試験 駅を検索").waitFor();
  await close.click();
  await page.getByRole("button", { name: "プロジェクト設定" }).click();
  await page.getByRole("button", { name: "保存データ" }).click();
  await page.getByLabel("削除対象").selectOption({ label: "手帳・改" });
  await page.getByText(/作業場所 2件/).waitFor();
  await page.getByRole("button", { name: "キャンセル" }).click();
  assert.equal(await rows.count(), 1);
  await page.getByLabel("削除対象").selectOption({ label: "手帳・改" });
  await page.getByRole("button", { name: "この記録を削除する" }).click();
  await page.getByText("保存データを削除しました。").waitFor();
  await page.keyboard.press("Escape");
  await page.getByText("履歴はまだありません").waitFor();
  assert.equal(await rows.count(), 0);
});

test("D1 保存データの保持期間と削除対象を広幅・狭幅で確認し、選択を変えると確認を取り消す", async t => {
  const service = samples(t, true);
  const page = await browser(t, service);
  await page.locator(".inspector").getByText("判定根拠").waitFor();
  const project = service.list(false).projects.find(p => p.name === "旅の手帳")!;
  await service.configure(project.id, { monitoring: false });
  await page.locator(".head").getByText(/全3プロジェクト/).waitFor();
  await page.getByRole("button", { name: "プロジェクト設定" }).click();
  await page.getByRole("button", { name: "保存データ" }).click();
  const days = page.getByLabel("稼働の履歴（日）");
  assert.equal(await days.inputValue(), "30");
  await days.fill("45");
  await page.getByRole("button", { name: "保持期間を保存" }).click();
  await page.getByText("保持期間を保存しました。").waitFor();
  assert.equal(service.diagnostics().retention.events, 45);
  const select = page.getByLabel("削除対象");
  await select.selectOption(project.id);
  await page.getByText(/作業場所 27件/).waitFor();
  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 980 : 840 });
    await page.locator("dialog.drawer").waitFor({ state: "detached" });
    await page.getByRole("button", { name: "この記録を削除する" }).click({ trial: true });
    await checkWidths(page);
    if (width === 1440 || width === 390) await capture(page, "storage-" + width);
  }
  await select.selectOption("");
  assert.equal(await page.getByText("この記録を削除する").count(), 0);
  await page.keyboard.press("Escape");
  assert.ok(service.list(true).rows.some(r => r.projectId === project.id));
});

test("A4〜A6・U2 報告の差分・競合の採用、切断中の変更、訂正・再開と保管後の検索", async t => {
  const { data, db, configs, run, head, linked, commit } = gitLab(t);
  const config = settings();
  config.save(configs({}));
  const root = join(data, "受信");
  const service = boardService(db, config, run, { root });
  await service.rescan({});
  const id = service.list(false).rows.find(r => !r.snapshot.main)!.id;
  const page = await browser(t, service);
  const rows = page.locator(".row");
  const detail = page.locator(".inspector");
  const search = page.getByRole("searchbox");
  const stage = page.getByLabel("作業段階", { exact: true });
  const send = async (source: string, report: object) => {
    publish(join(root, "inbox", "trial.report.ready"), { source, report, at: new Date().toISOString(), observedHead: head });
    service.tick();
    await service.idle();
  };
  await detail.getByText("判定根拠").waitFor();
  await search.fill("候補の順序");
  const base = { head, worktreeId: id, title: "本棚の検索補助", next: "候補の順序を確認",
    verification: { status: "partial", checked: "キーボードの試験", remaining: "画面読み上げ" } };
  await send("claude", { ...base, requestId: "req_first", create: true, expectedRevision: 0, stage: "awaiting_review" });
  await rows.getByText("レビュー待ち").waitFor();
  assert.equal(await rows.count(), 1);
  const taskId = service.detail(id).row.progress!.task!.taskId;
  await search.fill(taskId);
  await stage.selectOption("awaiting_review");
  await search.focus();
  await page.context().setOffline(true);
  await page.getByText(/更新通知に再接続中/).waitFor();
  const update = { ...base, taskId, expectedRevision: 1 };
  await send("codex", { ...update, requestId: "req_second", stage: "testing" });
  await page.context().setOffline(false);
  await detail.getByText(/表示条件から外れています/).waitFor({ timeout: 12000 });
  assert.equal(await rows.count(), 0);
  assert.ok(await search.evaluate(el => el.matches(":focus")));
  await stage.selectOption("");
  await rows.getByText("検証中").waitFor();
  assert.equal(await page.locator(".row[aria-pressed=true]").getAttribute("id"), id);
  await send("claude", { ...update, requestId: "req_conflict", stage: "on_hold", next: "再現手順を確認" });
  await detail.getByText("この報告を採用").waitFor();
  await page.setViewportSize({ width: 390, height: 840 });
  await checkWidths(page);
  await detail.getByText("この報告を採用").click();
  await detail.locator(".next").getByText("再現手順を確認").waitFor();
  assert.equal(service.detail(id).row.progress!.task!.revision, 3);
  await detail.getByText("報告を訂正").click();
  await checkWidths(page);
  await detail.getByLabel("機能名").fill("候補の読み上げ");
  await detail.getByLabel("報告する段階").selectOption("done");
  await detail.getByText("訂正を保存").click();
  await detail.getByText("作業を再開").waitFor();
  assert.equal(service.list(true).rows.length, 1);
  await detail.getByText("作業を再開").click();
  await detail.getByText("再開を記録").click();
  await detail.locator(".progress").getByText("実装中").waitFor();
  assert.equal(service.list(true).rows.length, 0);
  commit(linked, "追加.txt");
  await service.rescan({});
  await detail.getByText(/現在の版は未確認です/).waitFor();
  await detail.getByText("履歴へ移す").click();
  await detail.getByText("既存の作業に関連付ける").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".switch").getByText("作業履歴").click();
  await search.fill("候補の読み上げ");
  await rows.getByText("保管済み").waitFor();
  assert.equal(await rows.count(), 1);
  await rows.first().click();
  await detail.getByText("作業履歴").waitFor();
  assert.match(await detail.innerText(), /引き継ぎ/);
  await checkWidths(page);
  await detail.getByText("作業を再開").click();
  await detail.getByText("再開を記録").click();
  await detail.getByText("報告を訂正").waitFor();
  assert.equal(service.detail(id).row.progress?.task?.taskId, taskId);
  assert.equal(service.list(true).rows.length, 0);
});
