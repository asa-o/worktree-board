import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, renameSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { chromium, firefox, type Page } from "playwright-core";
import { receive } from "../src/activity/receive.ts";
import { applyEvents } from "../src/activity/store.ts";
import { publish } from "../src/activity/files.ts";
import { serve } from "../src/board/server.ts";
import { boardService, type BoardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { applyReport } from "../src/progress/store.ts";
import { createLab } from "../src/probe/lab.ts";
import { keyword, missingFolder, samples } from "./board-fixture.ts";
import { gitLab } from "./git-lab.ts";
import { graphSample } from "./graph-fixture.ts";
import { cleanupWarnings } from "../src/board/cleanup.ts";
import { longLab } from "./residual-fixture.ts";
import { cleanupLab } from "./cleanup-fixture.ts";

async function browser(t: TestContext, service: BoardService, zoom = 1, animate = false) {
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
  // C32 デバッグ起動から終了まで、画面の外部通信を検知する。
  context.on("request", request => {
    const url = new URL(request.url());
    if (/^https?:$/.test(url.protocol) && url.origin !== server.origin) errors.push("外部通信");
  });
  t.after(async () => {
    await context.close();
    await server.close();
    lab.close();
    assert.deepEqual(errors, []);
  });
  const page = await context.newPage();
  page.setDefaultTimeout(8000);
  page.on("pageerror", e => errors.push(e.message));
  if (animate) await page.emulateMedia({ reducedMotion: "reduce" });
  await page.goto(server.origin + "/#" + server.token + (animate ? "&motion=on" : ""));
  await page.getByRole("searchbox").waitFor();
  assert.equal(page.url(), server.origin + "/");
  assert.equal(await page.evaluate(() => devicePixelRatio), zoom);
  return page;
}

test("起動先を Firebase に統一し、デバッグ時は PC 内だけで開く", async t => {
  const lab = createLab();
  t.after(() => lab.close());
  async function launch(...args: string[]) {
    const child = spawn(process.execPath, ["src/board/cli.ts", "--port", "0", ...args], {
      windowsHide: true, env: lab.env, timeout: 15000,
    });
    const closed = once(child, "close");
    try {
      for await (const line of createInterface({ input: child.stdout })) {
        if (/^https?:/.test(line)) return new URL(line);
      }
      throw new Error("起動 URL を確認できません");
    } finally {
      child.kill();
      await closed;
    }
  }
  assert.equal((await launch()).hostname, "127.0.0.1");
  const config = join(lab.env.LOCALAPPDATA, "WorktreeBoard/firebase/production");
  mkdirSync(config, { recursive: true });
  const file = join(config, "firebase-target.json");
  writeFileSync(file, JSON.stringify({ projectId: "fictional-board", region: "asia-northeast1" }));
  assert.equal((await launch()).hostname, "127.0.0.1");
  writeFileSync(file, JSON.stringify({ projectId: "fictional-board", region: "asia-northeast1", boardDomain: "fake.web.app" }));
  assert.equal((await launch()).hostname, "127.0.0.1");
  writeFileSync(file, JSON.stringify({ projectId: "fictional-board", region: "asia-northeast1", boardDomain: "board.example.com" }));
  const url = await launch("--animate");
  assert.equal(url.origin, "https://board.example.com");
  assert.ok(/^#pc=\d+\.[\w-]{43}&motion=on$/.test(url.hash));
  assert.equal((await launch("--share")).origin, url.origin);
  assert.equal((await launch("--local")).hostname, "127.0.0.1");
  assert.equal((await launch("--db", ":memory:")).hostname, "127.0.0.1");
  writeFileSync(file, "{}");
  assert.equal((await launch()).hostname, "127.0.0.1");
});

for (const engine of [process.env.BOARD_BROWSER ?? "chrome", "firefox"]) {
  const gecko = engine === "firefox";
  test(`別サイトの HTTPS 画面からこの PC のボードへ接続する（${engine}）`, {
    skip: gecko && !existsSync(firefox.executablePath()) && "Playwright の Firefox が未導入",
  }, async t => {
    const hosting = "https://board.example.invalid";
    const service = samples(t, true);
    const project = service.confirmed().projects[0]!.id;
    let on = false;
    const server = await serve(service, 0, undefined, input => {
      if (input) {
        assert.deepEqual(input, { kind: "sharing", on: !on });
        on = !on;
      }
      return { enabled: true, bindings: [{ slot: "sample", project, allow: [], status: on ? "active" : "paused",
        last: 0, fingerprint: "", warning: "", omitted: 0 }] };
    }, hosting);
    t.after(() => server.close());
    const browser = gecko ? await firefox.launch() : await chromium.launch({ channel: engine, headless: true });
    t.after(() => browser.close());
    const context = await browser.newContext();
    if (!gecko) await context.grantPermissions(["local-network-access"], { origin: hosting });
    // ブラウザのオリジンを再現し、外部のサイトには接続しない。
    await context.route(hosting + "/**", route => route.fulfill({ contentType: "text/html", body:
      '<!doctype html><iframe referrerpolicy="no-referrer" allow="clipboard-write; loopback-network; local-network-access" ' +
      'sandbox="allow-same-origin allow-scripts allow-forms allow-popups allow-popups-to-escape-sandbox" src="' +
      server.origin + "/pc#" + new URL(server.launch).hash.split(".")[1] + '"></iframe>' }));
    const page = await context.newPage();
    page.setDefaultTimeout(8000);
    const posts: Promise<string>[] = [];
    page.on("response", response => {
      const request = response.request();
      if (request.method() !== "POST" || !request.url().startsWith(server.origin + "/")) return;
      // Chrome では最初のイベントだけでは Origin が省略される場合がある。
      posts.push(request.allHeaders().then(sent => {
        if (sent.origin !== server.origin || (sent.referer && sent.referer !== server.origin + "/pc")) return "送信元エラー";
        return new URL(request.url()).pathname + " " + response.status();
      }));
    });
    await page.goto(hosting);
    const frame = page.frameLocator("iframe");
    await frame.getByRole("searchbox").waitFor();
    await frame.locator(".row").first().waitFor();
    assert.equal(await frame.locator(".row").count(), 104);
    assert.ok(await page.evaluate(() => document.querySelector("iframe")!.contentDocument === null));
    const toggle = frame.getByRole("switch", { name: "この PC のデータ共有" });
    for (const value of [true, false]) {
      await toggle.click();
      await frame.locator(`[role=switch][aria-checked=${value}]`).waitFor();
      assert.equal(on, value);
    }
    assert.deepEqual(await Promise.all(posts), ["/pc/connect 200", "/api/sharing 200", "/api/sharing 200"]);
  });
}

async function checkWidths(page: Page) {
  const failures = await page.evaluate(() => [...document.querySelectorAll(
    "html, body, nav, main, .metrics, .row, .inspector, .feature, .caption, .scope, .grid, .controls, .copy, .settings, .branch, .comparison, .session, .diagnosis, .activity, .progress, .commands, .report-form, .report-history, .commit-line, .commit-parent, .memos, .memo-item, .memo-search, .memo-tools, .memo-markdown, .memo-scope, .cleanup, .cleanup-item, .candidate-row, .candidate-bar"
  )].filter(el => el.scrollWidth > el.clientWidth + 1).map(el => el.className || el.tagName));
  assert.deepEqual(failures, []);
}

async function capture(page: Page, label: string) {
  if (!process.env.BOARD_CAPTURE) return;
  const folder = process.env.BOARD_CAPTURE_DIR ?? ".local/screens";
  mkdirSync(folder, { recursive: true });
  await page.screenshot({ path: join(folder, label + ".png") });
}

test("削除候補の絞り込み、選択の解除、無視ファイルの確認とキャンセルを狭幅と広幅で確認する", async t => {
  const service = samples(t, true, undefined, true);
  const page = await browser(t, service);
  const candidates = page.locator(".metrics").getByText("削除候補");
  const all = page.getByLabel("表示中のすべてを選択");
  const choices = page.locator(".candidate-row input");
  const dialog = page.locator(".cleanup");
  const open = page.getByText("削除内容を確認");
  await candidates.click();
  await page.locator(".inspector").getByText("判定根拠").waitFor();
  assert.equal(await choices.count(), 35);
  await all.check();
  assert.equal(await page.locator(".candidate-row input:checked").count(), 35);
  await page.getByRole("searchbox").fill("繰り返し予定");
  assert.ok(await choices.count() > 0 && await choices.count() < 35);
  assert.ok(await open.isDisabled());
  await page.getByRole("searchbox").clear();
  await choices.first().check();
  await choices.nth(1).check();
  await page.locator(".candidate-row .row").first().focus();
  await page.keyboard.press("ArrowDown");
  assert.ok(await page.locator(".candidate-row .row").nth(1).evaluate(el => el.matches(":focus")));
  await page.locator(".inspector").getByText("判定根拠").waitFor();
  await checkWidths(page);
  await capture(page, "cleanup-list");
  // 画面例は架空の場所と容量を使う。Git を通す削除は別の試験で一時領域に限定する。
  await page.route("**/api/cleanup/preview", route => {
    const items = route.request().postDataJSON().ids.map((id: string, i: number) => {
      const { row } = service.detail(id);
      const board = service.list(false);
      const project = board.projects.find(p => p.id === row.projectId)!;
      return { id, project: project.name,
        path: row.snapshot.path, head: row.snapshot.head, branch: row.snapshot.branch, target: row.snapshot.target,
        integrated: true, canDeleteBranch: true, warnings: cleanupWarnings(row, project, board),
        blocked: null, stage: row.progress?.task?.stage ?? "unreported", sessions: row.sessions,
        bytes: i ? 6054381 : 20659294, ignored: i ? 0 : 2, examples: i ? [] : ["build/app.js", "build/app.css"] };
    });
    return route.fulfill({ json: { items, confirmation: "sample" } });
  });
  await open.click();
  const submit = dialog.getByText("2件を削除する");
  await submit.waitFor();
  assert.ok(await submit.isDisabled());
  await checkWidths(page);
  await capture(page, "cleanup-confirm");
  await dialog.getByText(/Git で無視/).click();
  assert.ok(await submit.isDisabled());
  await dialog.getByLabel(/注意事項がある/).check();
  assert.ok(await submit.isEnabled());
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.equal(await page.locator("aside.inspector").count(), 1);
  await page.getByLabel("詳細を閉じる").click();
  for (const width of [1024, 760, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await checkWidths(page);
    if (width === 390) await capture(page, "cleanup-narrow");
    await open.click();
    await submit.waitFor();
    assert.ok(await submit.isDisabled());
    await checkWidths(page);
    await dialog.getByText("キャンセル").click();
  }
  await page.locator(".switch").getByText("作業履歴").click();
  await candidates.waitFor({ state: "hidden" });
  assert.equal(await choices.count(), 0);
});

test("削除中の通信が切れても進捗だけを照会し、削除を再送しない", async t => {
  const service = samples(t, true, undefined, true);
  const page = await browser(t, service);
  let starts = 0, reads = 0;
  await page.route("**/api/cleanup/preview", route => {
    const [id] = route.request().postDataJSON().ids;
    const { row } = service.detail(id);
    return route.fulfill({ json: { confirmation: "sample", items: [{ id, project: "試験用",
      path: row.snapshot.path, branch: row.snapshot.branch, head: row.snapshot.head, bytes: 100, blocked: null,
      warnings: [], ignored: 0, integrated: true, stage: "done", sessions: [], canDeleteBranch: false }] } });
  });
  await page.route("**/api/cleanup/remove", route => {
    starts++;
    return route.fulfill({ json: { id: "sample", phase: "waiting", completed: 0, total: 1 } });
  });
  await page.route("**/api/cleanup/status", route => {
    reads++;
    assert.deepEqual(route.request().postDataJSON(), { id: "sample" });
    return route.fulfill({ status: 503, json: { error: "試験用の切断" } });
  });
  await page.locator(".metrics").getByText("削除候補").click();
  await page.locator(".candidate-row input").first().check();
  await page.getByText("削除内容を確認").click();
  await page.getByText("1件を削除する").click();
  await page.locator(".cleanup").waitFor({ state: "hidden" });
  await page.locator(".switch").getByText("作業履歴").click();
  await page.getByText("削除結果が不明です。再取得してください。").waitFor();
  assert.equal(reads, 3);
  assert.equal(starts, 1);
  assert.equal(await page.getByText("削除結果を見る").count(), 0);
  await page.getByLabel("削除通知を閉じる").click();
});

test("削除候補の一括実行で一時 Git の作業場所を片付け、指定したブランチだけを削除する", async t => {
  const { service, linked, extra, main, git } = await cleanupLab(t, true);
  const page = await browser(t, service);
  await page.locator(".metrics").getByText("削除候補").click();
  await page.getByLabel("表示中のすべてを選択").check();
  await page.getByText("削除内容を確認").click();
  const dialog = page.locator(".cleanup");
  await dialog.getByText("2件を削除する").waitFor({ timeout: 30000 });
  assert.equal(await dialog.locator("input:checked").count(), 0);
  await dialog.getByLabel(/ローカルブランチ probe/).check();
  await dialog.getByText("2件を削除する").click();
  await page.getByText("削除結果を見る").click({ timeout: 30000 });
  await dialog.getByText("ワークツリー 2件を削除", { exact: false }).waitFor({ timeout: 30000 });
  assert.equal(existsSync(linked) || existsSync(extra), false);
  assert.equal(git(main, "branch", "--list", "probe"), "");
  assert.match(git(main, "branch", "--list", "feature/extra"), /feature\/extra/);
  await dialog.getByText("閉じる", { exact: true }).click();
  await page.getByText("条件に一致する作業場所はありません").waitFor();
  await page.locator(".switch").getByText("作業履歴").click();
  await page.locator(".row").nth(1).waitFor();
  assert.equal(await page.locator(".row").count(), 2);
  assert.equal(await page.getByText("ワークツリーを削除").count(), 0);
});

test("一部削除を見送りと区別し、履歴から残ったフォルダだけを確認して削除する", { skip: process.platform !== "win32" }, async t => {
  const { service, linked, file, main } = await longLab(t, true);
  const page = await browser(t, service);
  const dialog = page.locator(".cleanup");
  const row = page.locator(".row").filter({ hasText: "probe" });
  // 試験領域の実際のパスは画像に入れない。削除は一時 Git の場所IDで処理する。
  await page.route("**/api/cleanup/preview", async route => {
    const response = await route.fetch();
    const data = await response.json();
    data.items[0].path = "D:/架空/カレンダー/追加作業";
    data.items[0].project = "週末カレンダー";
    data.items[0].examples = ["build/generated/classes/…/sample.class"];
    await route.fulfill({ response, json: data });
  });
  const captureDialog = async (name: string) => {
    if (!process.env.BOARD_CAPTURE) return;
    const folder = process.env.BOARD_CAPTURE_DIR ?? ".local/screens";
    mkdirSync(folder, { recursive: true });
    await dialog.screenshot({ path: join(folder, name + ".png") });
  };
  await row.click();
  await page.getByText("ワークツリーを削除", { exact: true }).click();
  await dialog.getByLabel(/注意事項がある/).check({ timeout: 20000 });
  await dialog.getByLabel(/Git で無視/).check();
  await dialog.getByText("1件を削除する").click();
  await page.getByText("削除結果を見る").click({ timeout: 30000 });
  await dialog.getByText(/Git 登録削除済み・フォルダ削除失敗/).waitFor({ timeout: 30000 });
  assert.match(await dialog.innerText(), /1件は一部削除/);
  assert.doesNotMatch(await dialog.innerText(), /見送り/);
  await checkWidths(page);
  await captureDialog("cleanup-partial");
  await dialog.getByText("閉じる", { exact: true }).click();
  await page.locator(".switch").getByText("作業履歴").click();
  await row.click();
  await page.getByText("残ったフォルダを確認").click();
  const submit = dialog.getByText("残ったフォルダを削除する");
  await submit.waitFor({ timeout: 20000 });
  assert.ok(await submit.isDisabled());
  assert.equal(await dialog.getByText(/ブランチ .* も削除/).count(), 0);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await checkWidths(page);
    if (width === 390) await captureDialog("cleanup-residual");
  }
  assert.ok(existsSync(file));
  await dialog.getByLabel(/注意事項がある/).check();
  assert.ok(await submit.isDisabled());
  await dialog.getByLabel(/Git で無視/).check();
  await submit.click();
  await page.getByText("削除結果を見る").click({ timeout: 30000 });
  await dialog.getByText("残っていたフォルダを削除しました。").waitFor({ timeout: 30000 });
  assert.ok(!existsSync(linked) && existsSync(join(main, "sample.txt")));
});

test("稼働通知がない場合は狭幅の詳細から注意事項に同意して個別に削除する", async t => {
  const { service, linked, main, git } = await cleanupLab(t);
  const page = await browser(t, service);
  await page.getByLabel("詳細を閉じる").click();
  await page.setViewportSize({ width: 390, height: 840 });
  const drawer = page.locator(".drawer");
  await page.locator(".row.main-tree").click();
  await drawer.getByRole("heading", { name: "ブランチの先端" }).waitFor();
  assert.equal(await drawer.getByText("ワークツリーを削除").count(), 0);
  await page.keyboard.press("Escape");
  await page.locator(".row").filter({ hasText: "probe" }).click();
  await drawer.getByText("ワークツリーを削除").click();
  const dialog = page.locator(".cleanup");
  const submit = dialog.getByText("1件を削除する");
  await submit.waitFor({ timeout: 20000 });
  assert.ok(await submit.isDisabled());
  await dialog.getByLabel(/注意事項がある/).check();
  await submit.click();
  await page.getByText("削除結果を見る").click({ timeout: 30000 });
  await dialog.getByText("作業フォルダを削除しました。").waitFor({ timeout: 20000 });
  await checkWidths(page);
  assert.ok(!existsSync(linked));
  assert.match(git(main, "branch", "--list", "probe"), /probe/);
  await page.keyboard.press("Escape");
  await page.locator(".row").filter({ hasText: "probe" }).waitFor({ state: "hidden" });
});

test("作業履歴で取り消しと削除の案内を広幅・狭幅に表示する", async t => {
  const page = await browser(t, samples(t, true, undefined, "archived"));
  await page.locator(".switch").getByText("作業履歴").click();
  const detail = page.locator(".inspector");
  const row = page.locator(".row").filter({ hasText: "繰り返し予定" });
  const undo = detail.getByRole("button", { name: "履歴への移動を取り消す" });
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 980 : 840 });
    await row.click();
    await undo.waitFor();
    assert.ok(await undo.isEnabled());
    assert.ok(await detail.getByText("ワークツリーを削除").isEnabled());
    await checkWidths(page);
    if (width !== 320) await capture(page, "archive-" + width);
    await detail.getByText("ワークツリーを削除").scrollIntoViewIfNeeded();
    await checkWidths(page);
    if (width === 390) await capture(page, "archive-cleanup");
    await page.keyboard.press("Escape");
    await detail.waitFor({ state: "hidden" });
  }
});

test("作業履歴から完了のまま戻し、再保管後に狭幅の履歴から現在の場所だけを削除する", async t => {
  const { service, id, linked, advance, extra, db } = await cleanupLab(t, true);
  const original = service.detail(id);
  const page = await browser(t, service);
  const row = page.locator(".row").filter({ hasText: "probe" });
  const detail = page.locator(".inspector");
  const undo = detail.getByRole("button", { name: "履歴への移動を取り消す" });
  const remove = detail.getByText("ワークツリーを削除");
  const openHistory = async () => {
    await page.keyboard.press("Escape");
    await page.locator(".switch").getByText("作業履歴").click();
    await page.locator("h1").getByText("連携診断").waitFor();
    await row.click();
    await detail.getByText("作業履歴", { exact: true }).waitFor();
  };
  await row.click();
  await detail.getByText("履歴へ移す").click();
  await undo.waitFor();
  await undo.click();
  await detail.getByText("履歴へ移す").waitFor();
  assert.deepEqual(service.detail(id).row.progress, original.row.progress);
  await detail.getByText("履歴へ移す").click();
  await undo.waitFor();
  await openHistory();
  await undo.click();
  await detail.getByText("履歴へ移す").waitFor();
  assert.deepEqual(service.detail(id).reports, original.reports);
  assert.equal(await page.locator(".row[aria-pressed=true]").getAttribute("id"), id);
  await page.locator(".metrics").getByText("削除候補").click();
  await row.waitFor();
  await detail.getByText("履歴へ移す").click();
  await undo.waitFor();
  await page.setViewportSize({ width: 390, height: 840 });
  // 狭幅の詳細が開く前に Escape を送ると、後から開いたダイアログが履歴ボタンを覆う。
  await page.getByRole("dialog", { name: "作業場所の詳細" }).waitFor();
  await openHistory();
  await undo.waitFor();
  await remove.click();
  const dialog = page.locator(".cleanup");
  await dialog.getByText("現在のワークツリーの状態").waitFor({ timeout: 20000 });
  await dialog.getByText("キャンセル").click();
  assert.ok(existsSync(linked));
  // 同じ履歴を開いたままでも、現在の行だけに届いた稼働通知を反映する。
  const notify = (kind: "turn.started" | "session.ended") => {
    advance(2000);
    applyEvents(db, [{ schemaVersion: 1, worktreeId: id, source: "claude", eventId: `evt_${kind.replace(".", "_")}`,
      kind, sessionKey: "session_archive", observedAt: new Date().toISOString() }]);
    service.tick();
  };
  notify("turn.started");
  await remove.click();
  await dialog.getByText("Claude Code ・ 処理中").waitFor({ timeout: 20000 });
  assert.ok(await dialog.getByText("1件を削除する").isDisabled());
  await dialog.getByText("キャンセル").click();
  notify("session.ended");
  await remove.click();
  const submit = dialog.getByText("1件を削除する");
  await submit.waitFor({ timeout: 20000 });
  assert.ok(await submit.isDisabled());
  await dialog.getByLabel(/注意事項がある/).check();
  await submit.click();
  await page.getByText("削除結果を見る").click({ timeout: 30000 });
  await dialog.getByText("作業フォルダを削除しました。").waitFor({ timeout: 20000 });
  await checkWidths(page);
  await dialog.getByRole("button", { name: "閉じる" }).last().click();
  assert.ok(!existsSync(linked) && existsSync(extra));
  await row.filter({ hasText: "片付け試験" }).click();
  await detail.getByText("作業履歴", { exact: true }).waitFor();
  assert.equal(await undo.count(), 0);
  assert.equal(await remove.count(), 0);
});

test("メモの追加、検索、編集、移動、ピン留め、原文コピーと削除を確認する", async t => {
  const service = samples(t, true);
  const page = await browser(t, service);
  const button = page.getByRole("button", { name: "メモ", exact: true });
  const dialog = page.getByRole("dialog", { name: "メモ", exact: true });
  const draft = dialog.getByLabel("新しいメモ");
  const scope = dialog.getByLabel("保存先");
  const entries = dialog.getByRole("article");
  const more = entries.first().getByLabel("その他の操作");
  const shelf = service.list(false).projects.find(p => p.name === "本棚")!;
  await page.locator(".inspector").getByText("判定根拠").waitFor();
  await button.click();
  await dialog.getByText("まだメモはありません").waitFor();
  assert.equal(await scope.inputValue(), "");
  assert.ok(await draft.evaluate(el => el.matches(":focus")));
  await draft.fill("次に試すこと");
  await draft.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true });
  await draft.press("Enter");
  assert.equal(await entries.count(), 0);
  await draft.press("Control+Enter");
  await entries.first().waitFor();
  await more.click();
  await dialog.getByText("移動", { exact: true }).click();
  await dialog.getByLabel("移動先").selectOption(shelf.id);
  await dialog.getByText("移動する").click();
  await dialog.getByText("表示", { exact: true }).click();
  await entries.first().getByText("次に試すこと").waitFor();
  assert.equal(await scope.inputValue(), shelf.id);
  await entries.first().getByText("編集", { exact: true }).click();
  const body = "### 表紙がない本の表示を確認\n- **長いタイトル**が途中で切れないか\n- 著者が複数いる本も試す";
  await dialog.getByLabel("メモを編集").fill(body);
  await dialog.getByText("保存", { exact: true }).click();
  await entries.locator("li strong").getByText("長いタイトル").waitFor();
  await draft.fill("読み終えた本は、背表紙の色を少し薄くしてはどうか。");
  await draft.press("Control+Enter");
  await entries.nth(1).getByLabel("ピン留め", { exact: true }).click();
  await entries.first().getByLabel("ピン留めを解除").waitFor();
  assert.equal(await entries.first().locator("li").count(), 2);
  await page.evaluate(() => {
    Object.defineProperty(navigator.clipboard, "writeText", { value: async (text: string) => { document.body.dataset.copied = text; } });
  });
  await more.click();
  await dialog.getByText("Markdown をコピー").click();
  await dialog.getByText("Markdown をコピーしました").waitFor();
  assert.equal(await page.evaluate(() => document.body.dataset.copied), body);
  const find = dialog.getByRole("searchbox");
  await find.fill("著者 確認");
  assert.equal(await entries.count(), 1);
  await find.clear();
  await draft.fill("検索結果から戻ったときに、スクロール位置を覚えておく。");
  await scope.selectOption("");
  await dialog.getByText("まだメモはありません").waitFor();
  await scope.selectOption(shelf.id);
  await entries.nth(1).waitFor();
  assert.match(await draft.inputValue(), /スクロール/);
  await capture(page, "memos");
  await entries.first().getByLabel("ピン留めを解除").click();
  await dialog.getByLabel("ピン留めを解除").waitFor({ state: "detached" });
  assert.equal(await dialog.getByLabel("ピン留めを解除").count(), 0);
  await page.keyboard.press("Escape");
  await page.getByText("入力を続ける").click();
  await draft.press("Control+Enter");
  await entries.nth(2).waitFor();
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
  assert.ok(await button.evaluate(el => el.matches(":focus")));
  await page.getByLabel("このプロジェクトのメモ").click();
  await entries.nth(2).waitFor();
  assert.equal(await scope.inputValue(), shelf.id);
  await more.click();
  await dialog.getByText("削除", { exact: true }).click();
  await dialog.getByText("キャンセル").click();
  assert.equal(await entries.count(), 3);
  await more.click();
  await dialog.getByText("削除", { exact: true }).click();
  await dialog.getByText("削除する").click();
  await entries.nth(2).waitFor({ state: "detached" });
  assert.equal(service.memos.list(shelf.id).length, 2);
});

test("メモの保存失敗、危険なリンク、長文、狭幅の詳細と Git 履歴への復帰", async t => {
  const service = samples(t, true);
  const page = await browser(t, { ...service, commits: async () => graphSample() });
  const dialog = page.locator(".memos");
  const draft = dialog.getByLabel("新しいメモ");
  await page.locator(".projects").getByText("本棚").click();
  await page.getByRole("button", { name: "メモ", exact: true }).click();
  await dialog.getByText("まだメモはありません").waitFor();
  await page.route("**/api/memos/*", route => route.abort(), { times: 1 });
  await draft.fill("**並び順**を切り替えた後に確認\n- 読んだ日\n- 本を追加した日");
  await draft.press("Control+Enter");
  await dialog.getByRole("alert").waitFor();
  assert.match(await draft.inputValue(), /並び順/);
  await draft.press("Control+Enter");
  const entries = dialog.getByRole("article");
  await entries.first().getByLabel("ピン留め", { exact: true }).click();
  await entries.first().getByLabel("ピン留めを解除").waitFor();
  await draft.fill("表紙がない本にも、タイトルを表示する。");
  await draft.press("Control+Enter");
  await entries.nth(1).waitFor();
  await page.keyboard.press("Escape");
  await page.getByLabel("詳細を閉じる").click();
  for (const width of [1024, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await page.locator(".row").first().click();
    await page.getByLabel("このプロジェクトのメモ").click();
    await entries.nth(1).waitFor();
    await checkWidths(page);
    if (width === 390) await capture(page, "memos-narrow");
    await page.keyboard.press("Escape");
    await page.locator(".drawer .inspector").waitFor();
    await page.keyboard.press("Escape");
    await page.locator(".drawer").waitFor({ state: "hidden" });
  }
  await page.getByRole("button", { name: "Git 履歴" }).click();
  await page.locator(".commit-line").first().click();
  await page.getByLabel("このプロジェクトのメモ").click();
  await entries.nth(1).waitFor();
  await draft.fill("<img src=/x onerror=alert(1)>\n\n![画像](https://example.invalid/x) [不可](javascript:alert) [試験](https://example.invalid/)\n\n" +
    "\u0060\u0060\u0060\n" + "長いコード".repeat(150) + "\n\u0060\u0060\u0060");
  await draft.press("Control+Enter");
  await dialog.getByText("全文を表示").click();
  assert.equal(await entries.locator("img, script").count(), 0);
  assert.equal(await entries.locator("a").count(), 1);
  assert.equal(await entries.locator("a").getAttribute("href"), "https://example.invalid/");
  await checkWidths(page);
  await page.keyboard.press("Escape");
  await page.getByLabel("コミットの詳細を閉じる").click();
  await page.getByRole("button", { name: "作業履歴" }).click();
  await page.getByRole("button", { name: "メモ", exact: true }).click();
  await entries.nth(2).waitFor();
});

test("メモは未登録で使用でき、倍率200%でも入力と破棄の確認ができる", async t => {
  const { db, run } = gitLab(t);
  const page = await browser(t, boardService(db, settings(), run), 2);
  await page.setViewportSize({ width: 390, height: 840 });
  await page.getByRole("button", { name: "メモ", exact: true }).click();
  await page.getByText("まだメモはありません").waitFor();
  await page.getByLabel("新しいメモ").fill("書きかけ");
  await page.keyboard.press("Escape");
  await checkWidths(page);
  await page.getByText("破棄して閉じる").click();
  await page.locator(".memos").waitFor({ state: "hidden" });
});

test("U1 プロジェクトや絞り込みを変えると詳細と Git ツリーが一覧の選択に追従する", async t => {
  const { root, main, linked, db, run, git, configs, commit } = gitLab(t);
  const shelf = join(root, "本棚");
  git(main, "init", "-q", "--initial-branch=main", shelf);
  commit(shelf, "読書.txt", "本を登録");
  commit(main, "予定.txt", "予定を追加");
  commit(linked, "訪問.txt", "訪問日を追加");
  const config = settings();
  config.save(configs({ name: "手帳" }, { name: "本棚", path: shelf }));
  const service = boardService(db, config, run);
  await service.rescan({});
  const page = await browser(t, service);
  const projects = page.locator(".projects");
  const pane = page.locator(".inspector");
  const rows = page.locator(".row");
  const selected = page.locator(".row[aria-pressed=true]");
  const tip = pane.locator(".commit-line").first();
  await projects.getByText("手帳").click();
  await rows.filter({ hasText: "訪問日を追加" }).click();
  await pane.getByRole("heading", { name: "試験 訪問日を追加" }).waitFor();
  await projects.getByText("本棚").click();
  assert.match(await selected.innerText(), /本を登録/);
  await pane.getByRole("heading", { name: "試験 本を登録" }).waitFor();
  await pane.getByRole("button", { name: "Git ツリー" }).click();
  await tip.click();
  await pane.getByText("ツリーに戻る").waitFor();
  await page.getByRole("button", { name: "メインのみ" }).click();
  await pane.getByText("ツリーに戻る").waitFor();
  await projects.getByText("手帳").click();
  await tip.getByText("試験 予定を追加").waitFor();
  assert.equal(await pane.getByText("ツリーに戻る").count(), 0);
  await page.getByRole("button", { name: "追加のみ" }).click();
  await tip.getByText("試験 訪問日を追加").waitFor();
  assert.match(await selected.innerText(), /訪問日を追加/);
  await projects.getByText("本棚").click();
  await page.getByText("条件に一致する作業場所はありません").waitFor();
  assert.equal(await pane.count(), 0);
  await page.getByRole("button", { name: "メインのみ" }).click();
  await tip.getByText("試験 本を登録").waitFor();
  await page.getByRole("button", { name: "詳細を閉じる" }).click();
  await projects.getByText("手帳").click();
  assert.equal(await pane.count(), 0);
});

test("右ペインの Git ツリーは選択したワークツリーと再走査後の先端に追従し、他の枝の履歴を混ぜない", async t => {
  const { main, linked, db, run, git, configs, commit } = gitLab(t);
  commit(linked, "訪問.txt", "訪問日を追加");
  commit(main, "予定.txt", "予定を追加");
  const config = settings();
  config.save(configs({}));
  const service = boardService(db, config, run);
  await service.rescan({});
  let requests = 0;
  const page = await browser(t, { ...service, worktreeCommits: (id, offset) => {
    requests++;
    return service.worktreeCommits(id, offset);
  } });
  const pane = page.locator(".inspector");
  const lines = pane.locator(".commit-line");
  const rows = page.locator(".row");
  await rows.filter({ hasText: "訪問日を追加" }).click();
  await pane.getByText("判定根拠").waitFor();
  assert.equal(requests, 0);
  await pane.getByRole("button", { name: "Git ツリー" }).click();
  await lines.first().getByText("試験 訪問日を追加").waitFor();
  assert.equal(await lines.count(), 2);
  await pane.locator(".graph-head").getByText("probe").waitFor();
  await rows.filter({ hasText: "予定を追加" }).click();
  await lines.first().getByText("試験 予定を追加").waitFor();
  assert.equal(await lines.count(), 2);
  await pane.locator(".graph-head").getByText("main").waitFor();
  await rows.filter({ hasText: "訪問日を追加" }).click();
  await lines.first().getByText("試験 訪問日を追加").waitFor();
  git(linked, "switch", "--detach", "-q");
  await pane.getByRole("button", { name: "ツリーを再取得" }).click();
  await pane.getByRole("alert").filter({ hasText: /ワークツリー一覧/ }).waitFor();
  await service.rescan({});
  await pane.locator(".graph-head").getByText(/detached HEAD/).waitFor();
  assert.equal(await pane.getByRole("alert").count(), 0);
  await lines.first().getByText("試験 訪問日を追加").waitFor();
  commit(linked, "地図.txt", "地図を追加");
  await page.locator(".actions").getByText("再取得").click();
  await lines.first().getByText("試験 地図を追加").waitFor();
  assert.equal(await lines.count(), 3);
  await pane.getByRole("button", { name: "詳細", exact: true }).click();
  await pane.getByText("判定根拠").waitFor();
  assert.equal(await lines.count(), 0);
  await page.getByRole("button", { name: "作業履歴", exact: true }).click();
  await page.getByRole("heading", { name: "作業履歴" }).waitFor();
  assert.equal(await pane.count(), 0);
});

test("右ペインの詳細とツリーの切り替え、続きを取得、親への移動、Esc での復帰を広幅・狭幅で確認する", async t => {
  const service = samples(t, true);
  const { id, snapshot } = service.list(false).rows.find(r => r.snapshot.branch === "feature/visit-label-0")!;
  const sample = graphSample();
  const tip = sample.commits[0]!;
  tip.id = snapshot.head!;
  tip.subject = snapshot.subject!;
  tip.refs = [{ kind: "branch", name: snapshot.branch! }];
  sample.commits[5]!.subject = "地図に訪問日のラベルを追加する";
  const page = await browser(t, { ...service, worktreeCommits: async (place, offset = 0) => ({
    ...sample, commits: place === id ? sample.commits.slice(offset, offset + 25) : [], more: !offset,
  }) });
  const pane = page.locator(".inspector");
  const lines = pane.locator(".commit-line");
  await page.getByRole("button", { name: "追加のみ" }).click();
  await page.locator(".projects").getByText("旅の手帳").click();
  assert.equal(await page.locator(".row[aria-pressed=true]").getAttribute("id"), id);
  await pane.getByText("報告を訂正").click();
  await pane.getByLabel("機能名").fill("編集中の機能名");
  await pane.getByRole("button", { name: "Git ツリー" }).click();
  await lines.first().waitFor();
  await checkWidths(page);
  await capture(page, "worktree-tree");
  const more = pane.getByRole("button", { name: "さらに古いコミットを表示" });
  await more.click();
  await more.waitFor({ state: "detached" });
  assert.equal(await lines.count(), 33);
  await pane.getByRole("button", { name: "詳細", exact: true }).click();
  assert.equal(await pane.getByLabel("機能名").inputValue(), "編集中の機能名");
  await pane.getByRole("button", { name: "Git ツリー" }).click();
  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    const first = page.locator(width > 1200 ? "aside.inspector .commit-line" : "dialog[open] .commit-line").first();
    await first.waitFor();
    await checkWidths(page);
    if (width === 390) await capture(page, "worktree-tree-narrow");
    await first.press("Enter");
    await pane.getByRole("button", { name: "ツリーに戻る" }).waitFor();
    await pane.locator(".commit-parent").getByText(sample.commits[1]!.subject!).click();
    await pane.getByRole("heading", { name: sample.commits[1]!.subject! }).waitFor();
    await checkWidths(page);
    await page.keyboard.press("Escape");
    await page.waitForSelector(".commit-line:focus");
    assert.ok(await lines.nth(1).evaluate(el => el.matches(":focus")));
  }
  await page.keyboard.press("Escape");
  await page.waitForSelector(".row:focus");
});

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
  const page = await browser(t, { ...service,
    commits: async (_, offset = 0) => ({
      ...data, version, commits: data.commits.slice(offset, offset + 20), more: !offset,
    }),
    worktreeCommits: async id => ({
      ...data, commits: [{ ...first, id: service.detail(id).row.snapshot.head! }, ...data.commits.slice(1)],
    }),
  }, 2);
  await page.setViewportSize({ width: 390, height: 980 });
  await page.locator(".main-tree").first().click();
  await page.getByRole("button", { name: "Git ツリー" }).click();
  await page.locator(".commit-line").first().waitFor();
  await checkWidths(page);
  await page.locator(".commit-line").first().click();
  await page.locator(".ref-pair").getByText(branch, { exact: true }).waitFor();
  await checkWidths(page);
  await page.getByRole("button", { name: "ツリーに戻る" }).click();
  await page.waitForSelector(".commit-line:focus");
  await page.keyboard.press("Escape");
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
    const path = settings.getByLabel(/絶対パス/);
    assert.match(await path.inputValue(), /本棚$/);
    await checkWidths(page);
    assert.equal(await settings.getByText("登録して走査").count(), 0);
    if (width === 1440 || width === 390) await capture(page, "settings-" + width);
    await path.fill("D:/移動した本棚");
    await settings.getByRole("button", { name: "共有", exact: true }).click();
    await settings.getByText(/共有は無効です/).waitFor();
    await checkWidths(page);
    await settings.getByRole("button", { name: "登録済み" }).click();
    assert.equal(await path.inputValue(), "D:/移動した本棚");
    await settings.getByLabel("操作するプロジェクト").selectOption({ label: "音声メモ" });
    assert.match(await path.inputValue(), /音声メモ$/);
    assert.equal(await settings.getByLabel("表示名").inputValue(), "音声メモ");
    await checkWidths(page);
    await page.keyboard.press("Escape");
  }
});

test("登録済みの監視先を手入力で訂正し、移動したフォルダを選んで保存する", async t => {
  const { main, db, run, root, data } = gitLab(t);
  const moved = join(root, "移動したフォルダ");
  let cancelled = true;
  const service = boardService(db, settings(), run, { pickFolder: async () => cancelled ? null : moved });
  await service.configure(null, { path: main, name: "手帳", target: "main", localOnly: true });
  const id = service.list(false).projects[0]!.id;
  const page = await browser(t, service);
  await page.getByRole("button", { name: "プロジェクト設定" }).click();
  const dialog = page.getByRole("dialog");
  const path = dialog.getByLabel(/絶対パス/);
  const pick = dialog.getByRole("button", { name: "フォルダを選択" });
  const save = dialog.getByRole("button", { name: "保存して再取得" });
  assert.equal(await path.inputValue(), main);
  await path.fill(" ");
  assert.ok(await save.isDisabled());
  await path.fill(data);
  await pick.click();
  await pick.waitFor();
  assert.equal(await path.inputValue(), data);
  await save.click();
  await dialog.getByRole("alert").filter({ hasText: "ルート" }).waitFor();
  assert.equal(service.list(false).projects[0]!.path, main);
  renameSync(main, moved);
  cancelled = false;
  await pick.click();
  await pick.waitFor();
  assert.equal(await path.inputValue(), moved);
  await save.click();
  await dialog.waitFor({ state: "hidden" });
  const project = service.list(false).projects[0]!;
  assert.deepEqual([project.id, project.path, project.localOnly, project.target], [id, moved, true, "main"]);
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

test("U1 要確認の優先順位・最終活動を確認する", async t => {
  const page = await browser(t, samples(t, true));
  const rows = page.locator(".row");
  const order = page.getByLabel("並び順", { exact: true });
  const help = page.getByRole("button", { name: "優先順位の基準" });
  const guide = page.locator("#order-guide");
  assert.equal(await order.inputValue(), "要確認を優先");
  assert.equal(await rows.first().locator(".priority").innerText(), "優先1");
  assert.match(await rows.first().innerText(), /競合あり/);
  assert.equal(await rows.first().locator("time").getAttribute("datetime"), "2026-12-29T05:37:48.000Z");
  assert.match(await rows.first().locator("time").innerText(), /12\/29\s+14:37/);
  assert.match(await rows.first().locator("time").getAttribute("title") ?? "", /エージェントの活動/);
  assert.match(await rows.filter({ hasText: "訪問日の地図ラベル" }).locator("time").getAttribute("title") ?? "", /進捗報告/);
  const unknown = rows.filter({ has: page.getByText("feature/keyboard-2", { exact: true }) });
  assert.equal(await unknown.locator(".row-time").innerText(), "—");
  await page.getByRole("button", { name: "連携診断" }).click();
  await page.getByText(/Git の最終走査/).waitFor();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "詳細を閉じる" }).click();
  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await help.click();
    await guide.waitFor();
    assert.equal(await guide.locator("li").count(), 4);
    await checkWidths(page);
    await help.click();
    await guide.waitFor({ state: "hidden" });
  }
  for (const [previous, current] of [["観測順", "最終活動順"], ["優先度順", "要確認を優先"]] as const) {
    await page.evaluate(value => {
      const old = JSON.parse(localStorage.getItem("board.filters")!);
      localStorage.setItem("board.filters", JSON.stringify({ ...old, query: "メイン", order: value }));
    }, previous);
    await page.reload();
    assert.equal(await order.inputValue(), current);
    assert.equal(await page.getByRole("searchbox").inputValue(), "メイン");
  }
});

test("U1 処理と対応待ちの両方が動き、動作軽減と手動の切り替えに従う", async t => {
  const page = await browser(t, samples(t, true));
  const motion = page.getByLabel("状態の動き");
  const rows = page.locator(".row");
  const working = rows.first().locator(".running .signal");
  const permission = rows.first().locator(".permission .signal");
  const question = rows.locator(".awaiting_answer .signal").first();
  const animation = (el: Element) => getComputedStyle(el, "::before").animationName;
  await page.emulateMedia({ reducedMotion: "no-preference" });
  await page.locator('[data-motion="on"]').waitFor();
  assert.equal(await motion.inputValue(), "auto");
  assert.equal(await working.evaluate(animation), "sweep");
  assert.equal(await permission.evaluate(animation), "breathe");
  assert.equal(await question.evaluate(animation), "breathe");
  assert.equal(await page.locator(".inspector .running .signal").evaluate(animation), "sweep");
  assert.equal(await page.locator(".inspector .permission .signal").evaluate(animation), "breathe");
  // アニメーションの指定だけでなく、実際に帯の位置と面の濃さが変わることを確認する。
  for (const high of [false, true]) {
    await Promise.all([
      page.waitForFunction(peak => {
        const band = getComputedStyle(document.querySelector(".row .working")!, "::before");
        const offset = new DOMMatrix(band.transform).m41;
        return peak ? offset > 20 : offset < -20;
      }, high),
      page.waitForFunction(peak => {
        const light = getComputedStyle(document.querySelector(".row .waiting")!, "::before");
        return peak ? Number(light.opacity) > .6 : Number(light.opacity) < .3;
      }, high),
    ]);
  }
  await page.emulateMedia({ reducedMotion: "reduce" });
  await page.locator('[data-motion="off"]').waitFor();
  assert.equal(await working.evaluate(animation), "none");
  assert.equal(await question.evaluate(animation), "none");
  await motion.selectOption("on");
  await page.reload();
  assert.equal(await motion.inputValue(), "on");
  assert.equal(await working.evaluate(animation), "sweep");
  assert.equal(await permission.evaluate(animation), "breathe");
  await motion.selectOption("off");
  await page.emulateMedia({ reducedMotion: "no-preference" });
  assert.equal(await working.evaluate(animation), "none");
  assert.equal(await permission.evaluate(animation), "none");
  assert.equal(await working.locator("svg").evaluate(el => getComputedStyle(el).animationName), "none");
  await motion.selectOption("auto");
  await page.locator('[data-motion="on"]').waitFor();
  await page.getByRole("button", { name: "作業履歴" }).click();
  await page.locator('[data-motion="off"]').waitFor();
  assert.equal(await page.locator(".signal").count(), 0);
});

test("U1 起動時に状態の動きを指定したブラウザでは端末設定に関係なく動き、オフにも戻せる", async t => {
  const page = await browser(t, samples(t, true), 1, true);
  const motion = page.getByLabel("状態の動き");
  assert.equal(await motion.inputValue(), "on");
  assert.ok(await page.evaluate(() => matchMedia("(prefers-reduced-motion: reduce)").matches));
  await page.locator('[data-motion="on"]').waitFor();
  await motion.selectOption("off");
  await page.reload();
  assert.equal(await motion.inputValue(), "off");
  await page.locator('[data-motion="off"]').waitFor();
});

test("U1 メインの目印と先端、種類別の集計、旧設定からの移行と表示条件の復元", async t => {
  const service = samples(t, true);
  const page = await browser(t, service);
  const rows = page.locator(".row");
  const main = rows.filter({ hasText: "旅程表に移動時間" });
  const scope = page.getByRole("group", { name: "作業場所の種類" });
  const detail = page.locator(".inspector");
  await detail.getByText("判定根拠").waitFor();
  assert.equal(await rows.locator(".main-badge").count(), 4);
  assert.equal(await main.locator(".main-badge").innerText(), "メイン");
  assert.match(await main.innerText(), /基準ブランチ/);
  assert.match(await main.innerText(), /変更あり 2件/);
  assert.doesNotMatch(await main.innerText(), /比較先と同じ|取り込み後|→/);
  assert.notEqual(await main.evaluate(el => getComputedStyle(el).backgroundColor),
    await rows.filter({ hasText: "録音タイマー" }).evaluate(el => getComputedStyle(el).backgroundColor));
  await main.click();
  await detail.getByText("ブランチの先端").waitFor();
  await detail.getByText("メイン", { exact: true }).waitFor();
  assert.match(await detail.innerText(), /手元の追跡参照と先端が一致/);
  assert.doesNotMatch(await detail.innerText(), /判定根拠|履歴の初出|比較先と同じ|→ main/);
  await checkWidths(page);
  await capture(page, "main-wide");
  await scope.getByText("追加のみ").click();
  await detail.getByRole("heading", { name: "本棚の並び順を記憶" }).waitFor();
  assert.equal(await rows.first().getAttribute("aria-pressed"), "true");
  assert.equal(await rows.count(), 100);
  await scope.getByText("メインのみ").click();
  assert.equal(await rows.count(), 4);
  assert.equal(await main.getAttribute("aria-pressed"), "true");
  assert.deepEqual(await page.locator(".metrics b").allTextContents(), ["4", "1", "1", "0", "0", "0"]);
  await page.reload();
  await scope.getByText("メインのみ").waitFor();
  assert.equal(await scope.getByText("メインのみ").getAttribute("aria-pressed"), "true");
  assert.equal(await rows.count(), 4);
  await page.getByRole("button", { name: "詳細を閉じる" }).click();
  for (const width of [1024, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await checkWidths(page);
    if (width === 390) await capture(page, "main-narrow");
    await main.focus();
    await page.keyboard.press("Enter");
    await detail.getByText("ブランチの先端").waitFor();
    await checkWidths(page);
    if (width === 390) await capture(page, "main-drawer");
    await page.keyboard.press("Escape");
    await page.waitForSelector(".row:focus");
  }
  const shelf = service.list(false).projects.find(p => p.name === "本棚")!;
  await page.evaluate(project => {
    const { scope, ...old } = JSON.parse(localStorage.getItem("board.filters")!);
    localStorage.setItem("board.filters", JSON.stringify({ ...old, main: false, query: "develop", project }));
  }, shelf.id);
  await page.reload();
  await scope.getByText("すべて").waitFor();
  assert.equal(await scope.getByText("すべて").getAttribute("aria-pressed"), "true");
  assert.equal(await page.getByRole("searchbox").inputValue(), "develop");
  assert.equal(await page.getByLabel("プロジェクト", { exact: true }).inputValue(), shelf.id);
  assert.equal(await rows.count(), 26);
  await rows.filter({ hasText: "メイン" }).click();
  await detail.getByText(/手元の追跡参照と先端が異なります/).waitFor();
});

test("メインしかないプロジェクトでも初回から選択でき、ブランチ変更と監視停止を追える", async t => {
  const { main, linked, db, configs, run, git, commit } = gitLab(t);
  git(main, "worktree", "remove", linked);
  const config = settings();
  config.save(configs({}));
  const service = boardService(db, config, run);
  await service.rescan({});
  const page = await browser(t, service);
  const row = page.locator(".row");
  const detail = page.locator(".inspector");
  await detail.getByText("ブランチの先端").waitFor();
  assert.equal(await row.count(), 1);
  assert.equal(await page.locator(".metrics b").nth(4).innerText(), "0");
  await page.getByRole("button", { name: "追加のみ" }).click();
  await page.getByRole("button", { name: "絞り込みを解除" }).click();
  const id = await row.getAttribute("id");
  git(main, "switch", "-qc", "feature/print");
  commit(main, "旅程.txt", "旅程を印刷");
  await service.rescan({});
  await row.getByText("履歴外 1件").waitFor();
  assert.equal(await row.locator(".main-badge").innerText(), "メイン");
  assert.equal(await row.getAttribute("id"), id);
  await detail.getByText("先端が未包含").waitFor();
  await service.configure(service.list(false).projects[0]!.id, { monitoring: false });
  await page.getByText("プロジェクトを登録しましょう").waitFor();
  await page.locator(".switch").getByText("作業履歴").click();
  await row.getByText("監視停止").waitFor();
  assert.equal(await row.locator(".main-badge").count(), 1);
});

test("初回走査中、初回コミット前、取得失敗と bare の管理元を区別する", async t => {
  const { main, root, db, configs, run, git, commit } = gitLab(t);
  const empty = join(root, "新規");
  const bare = join(root, "管理.git");
  git(main, "init", "-q", "--initial-branch=develop", empty);
  git(main, "init", "-q", "--bare", bare);
  const config = settings();
  config.save(configs({ path: empty, target: "develop" }, { path: bare }));
  const resume = Promise.withResolvers<void>();
  const service = boardService(db, config, async (cwd, args, allowOne) => {
    if (args.includes("--is-shallow-repository")) await resume.promise;
    return run(cwd, args, allowOne);
  });
  const page = await browser(t, service);
  const scan = service.rescan({});
  const row = page.locator(".main-tree");
  const actions = page.locator(".actions");
  const refresh = actions.getByRole("button", { name: "再取得" });
  const status = actions.getByRole("status");
  try {
    await row.getByText("詳細を取得中…").waitFor();
    assert.equal(await row.locator(".main-badge").count(), 1);
    assert.equal(await page.locator("button.row").count(), 0);
    // 自動走査を受信しても、右上の表示と再取得ボタンはそのまま。
    assert.equal(await status.textContent(), "");
    assert.equal(await refresh.locator(".spin").count(), 0);
    assert.ok(await refresh.isEnabled());
    const request = page.waitForRequest("**/api/rescan");
    await refresh.click();
    await request;
    assert.equal(await status.textContent(), "Git を走査中…");
    assert.equal(await refresh.locator(".spin").count(), 1);
    assert.ok(await refresh.isDisabled());
  } finally {
    resume.resolve();
    await scan;
  }
  await refresh.locator(".spin").waitFor({ state: "detached" });
  assert.ok(await refresh.isEnabled());
  assert.equal(await status.textContent(), "");
  await row.getByText("判定保留").waitFor();
  assert.match(await row.innerText(), /初回コミット前/);
  assert.doesNotMatch(await row.innerText(), /基準ブランチ|→/);
  const manager = page.locator(".row").filter({ hasText: "bare 管理元" });
  assert.equal(await manager.locator(".main-badge").count(), 0);
  assert.doesNotMatch(await manager.innerText(), /取得不可|段階未報告|判定保留/);
  await manager.click();
  await page.locator(".inspector").getByText(/作業ファイルを持たない/).waitFor();
  assert.equal(await page.getByRole("button", { name: "Git ツリー" }).count(), 0);
  await page.getByRole("button", { name: "メインのみ" }).click();
  assert.equal(await page.locator(".row").count(), 1);
  await row.click();
  await page.getByRole("button", { name: "Git ツリー" }).click();
  await page.getByText("コミットはまだありません").waitFor();
  const head = commit(empty, "予定.txt");
  await service.rescan({});
  await row.getByText(head.slice(0, 12)).waitFor();
  await row.getByText("基準ブランチ").waitFor();
  await page.locator(".commit-line").getByText("試験 予定.txt").waitFor();
  renameSync(empty, join(root, "退避"));
  await service.rescan({});
  await row.getByText("先端未確認").waitFor();
  await page.getByText(/作業場所を確認できません/).waitFor();
  assert.equal(await page.locator(".commit-line").count(), 0);
  assert.doesNotMatch(await row.innerText(), /基準ブランチ|変更なし/);
  assert.equal(await page.locator(".metrics b").nth(4).innerText(), "0");
});

test("U2 手動の再取得が失敗しても走査表示を止め、失敗理由を残す", async t => {
  const page = await browser(t, samples(t));
  await page.route("**/api/rescan", route => route.fulfill({ status: 500, json: { error: "手動再取得の試験エラー" } }));
  const refresh = page.locator(".actions").getByRole("button", { name: "再取得" });
  await refresh.click();
  await page.getByText("手動再取得の試験エラー").waitFor();
  assert.equal(await page.locator(".actions .spin").count(), 0);
  assert.equal(await page.locator(".actions [role=status]").textContent(), "");
  assert.ok(await refresh.isEnabled());
});

test("U1 104件・狭幅・広幅で検索、マウス選択、キーボード開閉、終了履歴を確認する", async t => {
  const page = await browser(t, samples(t, true));
  const search = page.getByRole("searchbox");
  const rows = page.locator(".row");
  const close = page.getByRole("button", { name: "詳細を閉じる" });
  const detail = page.locator(".inspector");
  await detail.getByText("判定根拠").waitFor();
  assert.equal(await rows.count(), 104);
  await detail.getByText("端末を再起動した後の表示順", { exact: true }).first().waitFor();
  assert.equal(await page.locator(".metrics b").nth(3).innerText(), "2");
  await checkWidths(page);
  await capture(page, "wide");
  await detail.getByText("2 セッション").waitFor();
  await detail.getByText(/承認の判断/).waitFor();
  await close.click();
  await page.waitForSelector(".row:focus");
  await search.fill("本棚の並び順を記憶");
  assert.equal(await rows.count(), 1);
  await search.fill("地図の変更を取り込む");
  assert.equal(await rows.count(), 1);
  await search.fill("detached HEAD");
  await rows.first().click();
  await detail.getByText("ローカルの枝・タグから到達不可").waitFor();
  await close.click();
  await page.waitForSelector(".row:focus");
  await search.clear();
  await page.locator(".projects button").filter({ hasText: "音声メモ" }).click();
  assert.equal(await rows.count(), 26);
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
  await search.clear();
  assert.equal(await rows.filter({ hasText: keyword }).getAttribute("aria-pressed"), "true");
  await page.locator(".metrics").getByText("稼働中").click();
  await detail.getByRole("heading", { name: "録音タイマーのずれを修正" }).waitFor();
  await page.locator(".metrics").getByText("すべて").click();
  await search.fill("存在しない文字列");
  assert.equal(await detail.count(), 0);
  assert.ok(await search.evaluate(el => el.matches(":focus")));
  await search.fill(keyword);
  await detail.getByText("先端が未包含").waitFor();
  assert.ok(await search.evaluate(el => el.matches(":focus")));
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
  assert.equal(await detail.count(), 0);
  await page.locator(".switch").getByText("作業履歴").click();
  await search.fill("配色を見直す");
  await rows.first().click();
  await detail.getByText(/登録終了　/).waitFor();
  await detail.getByText("祖先").waitFor();
  await checkWidths(page);
});

test("フォルダだけを失った場所を最後の件名で探し、報告がなくても履歴に移して一覧に戻す", async t => {
  const page = await browser(t, missingFolder(t));
  const subject = "経由地の並べ替えに対応する";
  const item = page.locator(".row").filter({ hasText: subject });
  const detail = page.locator(".inspector");
  const archive = detail.getByRole("button", { name: "履歴へ移す" });
  const search = page.getByRole("searchbox");
  await item.click();
  await archive.waitFor();
  await detail.getByText(/最終確認時点/).waitFor();
  assert.match(await item.innerText(), /判定保留[\s\S]*取得不可/);
  assert.equal(await detail.getByText("ワークツリーを削除").count(), 0);
  await checkWidths(page);
  await capture(page, "archive-place");
  await page.route("**/archive", route => route.fulfill({ status: 409, json: { error: "保管の再試行" } }), { times: 1 });
  await archive.click();
  await detail.getByRole("alert").filter({ hasText: "保管の再試行" }).waitFor();
  await archive.click();
  await item.waitFor({ state: "detached" });
  await detail.waitFor({ state: "detached" });
  await page.reload();
  await search.fill("経由地");
  await page.getByText("条件に一致する作業場所はありません").waitFor();
  await page.locator(".switch").getByText("作業履歴").click();
  await item.getByText("保管済み").waitFor();
  assert.equal(await item.count(), 1);
  assert.match(await item.innerText(), /履歴外[\s\S]*変更なし/);
  await detail.getByRole("button", { name: "一覧に戻す" }).waitFor();
  await page.getByLabel("詳細を閉じる").click();
  await detail.waitFor({ state: "detached" });
  await page.setViewportSize({ width: 390, height: 900 });
  await item.click();
  const restore = detail.getByRole("button", { name: "一覧に戻す" });
  await restore.waitFor();
  await checkWidths(page);
  await capture(page, "archive-place-narrow");
  await page.setViewportSize({ width: 320, height: 840 });
  await checkWidths(page);
  await restore.click();
  await detail.waitFor({ state: "detached" });
  await item.waitFor({ state: "detached" });
  await page.locator(".switch").getByText("ワークツリー").click();
  await item.click();
  await archive.waitFor();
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
  await page.setViewportSize({ width: 390, height: 980 });
  await page.getByRole("button", { name: "メインのみ" }).click();
  await checkWidths(page);
  await page.locator(".main-tree").first().click();
  await page.locator(".inspector").getByText("ブランチの先端").waitFor();
  await checkWidths(page);
  await page.keyboard.press("Escape");
  await page.getByRole("group", { name: "作業場所の種類" }).getByText("すべて").click();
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

test("U2 Codex の操作待ちを一覧と詳細で示し、対応済みと取り消しを狭幅でも確認する", async t => {
  const page = await browser(t, samples(t, "questions"));
  const search = page.getByRole("searchbox");
  const row = page.locator(".row").filter({ hasText: "録音の保存先を連携" });
  const detail = page.locator(".inspector");
  await search.fill("操作待ち");
  await row.click();
  await detail.getByText(/操作待ちと推定/).waitFor();
  assert.ok(await detail.getByRole("button", { name: "ワークツリーを削除" }).isDisabled());
  await detail.locator(".session .waiting").waitFor();
  assert.deepEqual(await row.locator(".state").allTextContents(), ["操作待ち"]);
  assert.equal(await row.locator(".waiting").evaluate(el => getComputedStyle(el, "::before").animationName), "breathe");
  assert.match(await row.innerText(), /検証中/);
  assert.deepEqual((await page.locator(".metrics b").allTextContents()).slice(0, 3), ["1", "1", "0"]);
  await detail.getByRole("button", { name: "対応済みにする" }).scrollIntoViewIfNeeded();
  await checkWidths(page);
  await capture(page, "manual-action");
  await detail.getByRole("button", { name: "対応済みにする" }).click();
  await row.waitFor({ state: "detached" });
  await page.setViewportSize({ width: 390, height: 840 });
  await detail.getByRole("button", { name: "操作待ちに戻す" }).waitFor();
  assert.equal(await detail.locator(".session .waiting").count(), 0);
  await checkWidths(page);
  await detail.getByRole("button", { name: "操作待ちに戻す" }).click();
  await detail.locator(".session .waiting").waitFor();
  await checkWidths(page);
  await page.keyboard.press("Escape");
  await row.locator(".awaiting_action .waiting").waitFor();
  await checkWidths(page);
  await capture(page, "manual-action-mobile");
});

test("U2 Codex の質問は処理の継続と停止を一覧と詳細で区別する", async t => {
  const page = await browser(t, samples(t, "questions"));
  const search = page.getByRole("searchbox");
  const ongoing = page.locator(".row").filter({ hasText: "録音タイマーのずれを修正" });
  const paused = page.locator(".row").filter({ hasText: "旅程表の訪問日表示" });
  const detail = page.locator(".inspector");
  await search.fill("Codex 回答待ち");
  await ongoing.click();
  await detail.locator(".session .working").waitFor();
  await detail.locator(".session .waiting").waitFor();
  assert.equal(await detail.locator(".session").count(), 1);
  assert.equal(await detail.locator(".question-action").count(), 0);
  assert.equal(await ongoing.locator(".activity-item").count(), 1);
  assert.deepEqual(await ongoing.locator(".state").allTextContents(), ["処理中", "回答待ち"]);
  assert.deepEqual(await paused.locator(".state").allTextContents(), ["回答待ち"]);
  assert.match(await ongoing.innerText(), /Codex の質問を確認/);
  assert.doesNotMatch(await detail.innerText(), /Claude の返答|複数セッション/);
  await checkWidths(page);
  await capture(page, "codex-question");
  await search.fill("Codex 回答待ち 処理中");
  await paused.waitFor({ state: "detached" });
  await ongoing.waitFor();
  await search.fill("Codex 回答待ち");
  await paused.click();
  await detail.locator(".session .working").waitFor({ state: "detached" });
  await detail.locator(".session .waiting").waitFor();
  await checkWidths(page);
  await page.setViewportSize({ width: 390, height: 840 });
  await checkWidths(page);
  await page.keyboard.press("Escape");
  await ongoing.click();
  await detail.locator(".session .working").waitFor();
  await detail.locator(".session .waiting").waitFor();
  await checkWidths(page);
  await capture(page, "codex-question-mobile");
});

test("U2 Codex の質問表示、途中入力、停止と回答後の再開を画面を開いたまま反映する", async t => {
  const { data, db, configs, run, linked } = gitLab(t);
  const config = settings();
  config.save(configs({ name: "音声メモ" }));
  const root = join(data, "連携");
  const service = boardService(db, config, run, { root });
  await service.rescan({});
  const send = async (name: string, turn = "a", tool?: string, id?: string) => {
    const event = await receive(root, "codex", { hook_event_name: name, session_id: "sample", cwd: linked,
      turn_id: turn, tool_name: tool, tool_use_id: id });
    assert.ok(event);
    service.tick();
    // Windows で一時リポジトリを片付ける前に、通知による Git 走査を終える。
    await service.idle();
    return event.worktreeId;
  };
  const id = await send("UserPromptSubmit");
  const page = await browser(t, service);
  const row = page.locator("#" + id);
  const detail = page.locator(".inspector .session");
  const counts = page.locator(".metrics b");
  await row.click();
  await detail.locator(".working").waitFor();
  await send("PostToolUse", "a", "request_user_input_async", "first");
  await detail.locator(".waiting").waitFor();
  await row.locator(".waiting").waitFor();
  assert.equal(await row.locator(".working").count(), 1);
  assert.equal(await counts.nth(2).innerText(), "1");
  await send("UserPromptSubmit");
  await row.locator(".waiting").waitFor({ state: "detached" });
  await detail.locator(".waiting").waitFor({ state: "detached" });
  assert.equal(await detail.locator(".working").count(), 1);
  await send("PreToolUse", "a", "request_user_input", "second");
  await row.locator(".waiting").waitFor();
  await detail.locator(".waiting").waitFor();
  assert.equal(await row.locator(".working").count(), 0);
  assert.equal(await counts.nth(2).innerText(), "0");
  await send("PostToolUse", "a", "request_user_input", "second");
  await row.locator(".working").waitFor();
  await detail.locator(".working").waitFor();
  assert.equal(await detail.locator(".waiting").count(), 0);
  await send("PostToolUse", "a", "request_user_input_async", "third");
  await send("Stop");
  await detail.getByRole("button", { name: "対応済みにする" }).waitFor();
  assert.equal(await row.locator(".working").count(), 0);
  assert.equal(await row.locator(".waiting").count(), 1);
  assert.doesNotMatch(await detail.innerText(), /Claude/);
  await detail.getByRole("button", { name: "対応済みにする" }).click();
  await row.getByText("対応済み", { exact: true }).waitFor();
  await send("UserPromptSubmit", "b");
  await detail.locator(".working").waitFor();
  assert.equal(await detail.locator(".question-action").count(), 0);
});

test("U2 回答不要の質問を詳細で対応済みにし、再表示と取り消しを狭幅でも確認する", async t => {
  const service = samples(t, true);
  const page = await browser(t, service);
  const row = page.locator(".row").filter({ hasText: "カレンダーの祝日表示" });
  const detail = page.locator(".inspector");
  const close = detail.getByRole("button", { name: "詳細を閉じる" });
  const handle = detail.getByRole("button", { name: "対応済みにする" });
  const undo = detail.getByRole("button", { name: "回答待ちに戻す" });
  const count = page.locator(".metrics b").nth(1);
  const before = Number(await count.innerText());
  const at = await row.locator("time").getAttribute("datetime");
  await row.click();
  await handle.waitFor();
  await handle.scrollIntoViewIfNeeded();
  await checkWidths(page);
  await capture(page, "question");
  await page.route("**/api/worktrees/*/question", route => route.fulfill({
    status: 409, json: { error: "質問の状態が変わりました。" },
  }), { times: 1 });
  await handle.click();
  await detail.getByRole("alert").filter({ hasText: "質問の状態" }).waitFor();
  assert.ok(await handle.isEnabled());
  await handle.click();
  await undo.waitFor();
  await row.getByText("対応済み", { exact: true }).waitFor();
  assert.equal(await row.locator(".signal").count(), 0);
  assert.equal(await row.locator("time").getAttribute("datetime"), at);
  assert.equal(Number(await count.innerText()), before - 1);
  assert.match(await row.innerText(), /設計中/);
  assert.doesNotMatch(await row.innerText(), /Claude の質問を確認/);
  assert.equal(await detail.getByRole("alert").count(), 0);
  await page.setViewportSize({ width: 390, height: 840 });
  await page.reload();
  await page.getByRole("searchbox").fill("対応済み");
  await row.click();
  await undo.waitFor();
  await checkWidths(page);
  await undo.click();
  await handle.waitFor();
  await detail.locator(".state.awaiting_answer .waiting").waitFor();
  await row.waitFor({ state: "detached" });
  assert.equal(Number(await count.innerText()), 0);
  await checkWidths(page);
  await close.click();
  await page.getByRole("searchbox").clear();
  await row.locator(".state.awaiting_answer .waiting").waitFor();
  assert.equal(Number(await count.innerText()), before);
});

test("U2 Claude の設計中の質問を要確認に出し、次の依頼で回答待ちから処理中に戻す", async t => {
  const { data, db, configs, run, head, linked } = gitLab(t);
  const config = settings();
  config.save(configs({ name: "週末カレンダー" }));
  const root = join(data, "連携");
  const service = boardService(db, config, run, { root });
  await service.rescan({});
  const send = async (name: string, message?: string) => {
    const event = await receive(root, "claude", { hook_event_name: name, session_id: "sample", cwd: linked,
      last_assistant_message: message });
    assert.ok(event);
    service.tick();
    await service.idle();
    return event;
  };
  const { worktreeId, turnRef } = await send("UserPromptSubmit");
  const report = applyReport(db, "claude", { worktreeId, turnRef, head, stage: "designing", title: "祝日の配色",
    create: true, expectedRevision: 0, requestId: "req_colors", verification: { status: "not_run" } }, new Date().toISOString(), head);
  assert.equal(report.status, "accepted");
  await service.rescan({});
  const page = await browser(t, service);
  const row = page.locator("#" + worktreeId);
  const detail = page.locator(".inspector");
  const counts = page.locator(".metrics b");
  await row.click();
  await detail.locator(".state.running").waitFor();
  await send("Stop", "架空の色見本はどちらがよいですか？");
  await row.getByText("回答待ち", { exact: true }).waitFor();
  await detail.getByText(/回答待ちと推定/).waitFor();
  assert.match(await row.innerText(), /設計中/);
  assert.match(await row.innerText(), /優先2/);
  assert.equal(await counts.nth(1).innerText(), "1");
  assert.equal(await counts.nth(2).innerText(), "0");
  assert.doesNotMatch(await page.locator("body").innerText(), /今回の報告なし|架空の色見本|応答終了/);
  assert.equal(service.diagnostics().reception.sources.claude.missingReports, 0);
  assert.equal(service.detail(worktreeId).row.progress?.task?.verification?.status, "not_run");
  await checkWidths(page);
  await page.setViewportSize({ width: 390, height: 840 });
  await detail.locator(".state.awaiting_answer").waitFor();
  await checkWidths(page);
  await page.keyboard.press("Escape");
  await page.getByRole("searchbox").fill("回答待ち");
  assert.equal(await page.locator(".row").count(), 1);
  await checkWidths(page);
  await send("UserPromptSubmit");
  await row.waitFor({ state: "detached" });
  await page.getByRole("searchbox").clear();
  await row.getByText("処理中", { exact: true }).waitFor();
  assert.equal(await counts.nth(1).innerText(), "0");
  assert.equal(await counts.nth(2).innerText(), "1");
  await send("Stop", "配色案をまとめました。");
  await row.getByText("応答終了", { exact: true }).waitFor();
  assert.equal(await row.locator(".signal").count(), 0);
  assert.match(await row.innerText(), /設計中/);
});

test("A5・U2 main で始めた Codex の稼働を設計書のある行に移し、先端の件名と停止を反映する", async t => {
  const { data, main, linked, db, configs, run, git } = gitLab(t);
  git(main, "commit", "--allow-empty", "-qm", "本の登録画面を統合する");
  git(linked, "branch", "-m", "feature/reading-order");
  writeFileSync(join(linked, "設計.md"), "並び順を本棚ごとに記憶する。");
  git(linked, "add", "設計.md");
  git(linked, "commit", "-qm", "本棚の並び順の設計を追加");
  const head = git(linked, "rev-parse", "HEAD");
  const config = settings();
  config.save(configs({ name: "読書ノート" }));
  const root = join(data, "連携");
  const service = boardService(db, config, run, { root });
  await service.rescan({});
  const id = service.list(false).rows.find(r => !r.snapshot.main)!.id;
  const design = { session_id: "設計", cwd: linked };
  await receive(root, "claude", { ...design, hook_event_name: "UserPromptSubmit" });
  await receive(root, "claude", { ...design, hook_event_name: "Stop" });
  service.tick();
  await service.idle();
  const page = await browser(t, service);
  const mainRow = page.locator(".row.main-tree");
  const row = page.locator("#" + id);
  const raw = { session_id: "例", turn_id: "実装", cwd: main };
  const flush = async () => { service.tick(); await service.idle(); };
  const start = await receive(root, "codex", { ...raw, hook_event_name: "UserPromptSubmit" });
  await flush();
  await mainRow.locator(".working").waitFor();
  assert.match(await mainRow.innerText(), /本の登録画面/);
  publish(join(root, "inbox", "target.report.ready"), {
    source: "codex", at: new Date().toISOString(), observedHead: head, target: { worktreeId: id, turnRef: start!.turnRef },
  });
  await flush();
  await row.locator(".working").waitFor();
  await mainRow.locator(".working").waitFor({ state: "detached" });
  assert.match(await row.innerText(), /本棚の並び順の設計/);
  await row.click();
  await page.locator(".inspector .session .working").waitFor();
  assert.equal(await page.locator(".inspector .session").count(), 2);
  await checkWidths(page);
  await capture(page, "worktree-handoff");
  await page.locator(".metrics").getByText("稼働中").click();
  await mainRow.waitFor({ state: "detached" });
  assert.equal(await page.locator(".row").count(), 1);
  await page.setViewportSize({ width: 390, height: 840 });
  await page.locator(".inspector .session .working").waitFor();
  await checkWidths(page);
  await receive(root, "codex", { ...raw, hook_event_name: "Stop" });
  await flush();
  await row.waitFor({ state: "detached" });
  assert.equal(await page.locator(".metrics b").nth(2).innerText(), "0");
});

test("U2 メインの稼働の差分だけを取得し、短い承認照会・承認待ち・停止・再開を区別する", async t => {
  const { data, main, db, configs, run } = gitLab(t);
  const config = settings();
  config.save(configs({}));
  const root = join(data, "連携");
  let time = Date.now();
  const service = boardService(db, config, run, { root, now: () => time });
  await service.rescan({});
  const page = await browser(t, service);
  const search = page.getByRole("searchbox");
  const rows = page.locator(".row");
  const detail = page.locator(".inspector");
  await detail.getByText("ブランチの先端").waitFor();
  const id = await page.locator(".main-tree").getAttribute("id");
  const requests: string[] = [];
  page.on("request", request => requests.push(new URL(request.url()).pathname));
  const advance = async (ms: number) => {
    time += ms;
    service.tick();
    await service.idle();
  };
  const send = async (name: string, turn = "t1") => {
    const event = await receive(root, "codex", {
      hook_event_name: name, cwd: main, turn_id: turn, session_id: "demo", prompt: "token=secret-example",
    }, new Date(++time).toISOString());
    assert.ok(event);
    await advance(0);
  };
  await send("UserPromptSubmit");
  await rows.getByText("処理中").waitFor();
  await page.getByLabel("担当", { exact: true }).selectOption("codex");
  await page.locator(".metrics").getByText("稼働中").click();
  await search.focus();
  await send("PermissionRequest");
  await detail.getByText(/承認の照会/).waitFor();
  assert.equal(await detail.locator(".session .working").count(), 1);
  assert.equal(await rows.locator(".permission").count(), 0);
  await advance(1500);
  await send("PostToolUse");
  await detail.getByText(/ツール実行/).waitFor();
  await send("PermissionRequest");
  await detail.getByText(/承認の照会/).nth(1).waitFor();
  await advance(9000);
  assert.equal(await rows.locator(".working").count(), 1);
  assert.equal(await detail.locator(".session .waiting").count(), 0);
  await advance(1000);
  await detail.getByText(/承認の判断/).waitFor();
  await rows.locator(".permission .waiting").waitFor();
  assert.equal(await rows.locator(".working").count(), 0);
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
  assert.equal(await rows.count(), 2);
  await rows.filter({ hasText: "probe" }).click();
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
  assert.equal(await search.inputValue(), "probe");
  assert.equal(await rows.count(), 1);
  await search.clear();
  assert.equal(await rows.count(), 2);
  await rows.filter({ hasText: "probe" }).click();
  await detail.getByText("試験 駅を検索").waitFor();
  await close.click();
  await page.getByRole("button", { name: "プロジェクト設定" }).click();
  await page.getByRole("button", { name: "保存データ" }).click();
  await page.getByLabel("削除対象").selectOption({ label: "手帳・改" });
  await page.getByText(/作業場所 2件/).waitFor();
  await page.getByRole("button", { name: "キャンセル" }).click();
  assert.equal(await rows.count(), 2);
  await page.getByLabel("削除対象").selectOption({ label: "手帳・改" });
  await page.getByRole("button", { name: "この記録を削除する" }).click();
  await page.getByText("保存データを削除しました。").waitFor();
  await page.keyboard.press("Escape");
  await page.getByText("履歴はまだありません").waitFor();
  assert.equal(await rows.count(), 0);
});

test("U2 長期停滞の一覧と詳細が判定日数の変更で更新される", async t => {
  const { db, run, configs, head } = gitLab(t);
  const config = settings();
  config.save(configs({}));
  const service = boardService(db, config, run, { now: () => Date.parse("2026-12-29T06:00:00.000Z") });
  await service.rescan({});
  const id = service.list(false).rows.find(r => !r.snapshot.main)!.id;
  applyReport(db, "codex", { worktreeId: id, head, stage: "implementing", title: "しおりを編集",
    create: true, expectedRevision: 0, requestId: "req_shelf" }, "2026-12-21T06:00:00.000Z", head);
  await service.rescan({});
  const page = await browser(t, service);
  const row = page.locator(".row").filter({ hasText: "しおりを編集" });
  await row.getByText("長期停滞", { exact: true }).waitFor();
  await row.click();
  await page.locator(".inspector").getByText(/以降、活動を確認できていません/).waitFor();
  await checkWidths(page);
  await page.getByRole("button", { name: "プロジェクト設定" }).click();
  await page.getByRole("button", { name: "保存データ" }).click();
  await page.getByLabel("長期停滞の判定（日）").fill("10");
  await page.getByRole("button", { name: "判定日数を保存" }).click();
  await page.getByText("長期停滞の判定日数を保存しました。").waitFor();
  await page.keyboard.press("Escape");
  await row.getByText("長期停滞", { exact: true }).waitFor({ state: "detached" });
  await page.locator(".inspector").getByText(/以降、活動を確認できていません/).waitFor({ state: "detached" });
  assert.equal(await page.locator(".metrics b").nth(1).innerText(), "0");
});

test("D1 保存データの保持期間と削除対象を広幅・狭幅で確認し、選択を変えると確認を取り消す", async t => {
  const service = samples(t, true);
  const page = await browser(t, service);
  await page.locator(".inspector").getByText("判定根拠").waitFor();
  const project = service.list(false).projects.find(p => p.name === "旅の手帳")!;
  service.memos.change(project.id, { action: "add", body: "日付を確認する" });
  await service.configure(project.id, { monitoring: false });
  await page.locator(".head").getByText(/全3プロジェクト/).waitFor();
  await page.getByRole("button", { name: "プロジェクト設定" }).click();
  await page.getByRole("button", { name: "保存データ" }).click();
  const days = page.getByLabel("稼働の履歴（日）");
  const threshold = page.getByLabel("長期停滞の判定（日）");
  assert.equal(await threshold.inputValue(), "7");
  await threshold.fill("14");
  await page.getByRole("button", { name: "判定日数を保存" }).click();
  await page.getByText("長期停滞の判定日数を保存しました。").waitFor();
  assert.equal(service.diagnostics().inactivityDays, 14);
  assert.equal(service.diagnostics().retention.events, 30);
  assert.equal(await days.inputValue(), "30");
  await days.fill("45");
  await page.getByRole("button", { name: "保持期間を保存" }).click();
  await page.getByText("保持期間を保存しました。").waitFor();
  assert.equal(service.diagnostics().retention.events, 45);
  assert.equal(service.diagnostics().inactivityDays, 14);
  const select = page.getByLabel("削除対象");
  await select.selectOption(project.id);
  await page.getByText(/作業場所 27件/).waitFor();
  await page.getByText(/メモ 1件/).waitFor();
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

test("A4・U2 別の主作業があるときは最新の新規報告だけを選べ、途中経過も確認できる", async t => {
  const service = samples(t, "occupied");
  const page = await browser(t, service);
  const row = page.locator(".row").filter({ hasText: "再生速度の設定" });
  const detail = page.locator(".inspector");
  const candidate = detail.locator(".candidate-report");
  const earlier = detail.locator(".report-history").getByText(/途中経過/);
  await row.click();
  await candidate.getByText("別の主作業あり").waitFor();
  assert.equal(await candidate.count(), 1);
  assert.match(await candidate.innerText(), /新規報告 3件のうち最新/);
  assert.match(await candidate.innerText(), /アプリを開き直して/);
  assert.equal(await earlier.count(), 2);
  for (const width of [1440, 390]) {
    await page.setViewportSize({ width, height: width === 1440 ? 1180 : 960 });
    await page.evaluate(() => window.scrollTo(0, 0));
    await candidate.scrollIntoViewIfNeeded();
    await checkWidths(page);
    await capture(page, "occupied-" + width);
  }
  await candidate.getByText("現在の報告を維持").click();
  await candidate.waitFor({ state: "detached" });
  await detail.locator(".report-history").getByText(/見送り/).waitFor();
  assert.equal(await earlier.count(), 2);
  assert.match(await detail.locator(".progress").innerText(), /版1/);
});

test("A4・U2 自己競合を後続報告で要確認から外し、詳細に見送りの履歴を残す", async t => {
  const { data, db, configs, run, head, linked } = gitLab(t);
  const config = settings();
  config.save(configs({}));
  const root = join(data, "受信");
  const service = boardService(db, config, run, { root });
  await service.rescan({});
  const start = await receive(root, "codex", { hook_event_name: "UserPromptSubmit", session_id: "sample", cwd: linked });
  assert.ok(start?.turnRef);
  const { worktreeId, turnRef } = start;
  const send = async (report: object) => {
    publish(join(root, "inbox", "trial.report.ready"), { source: "codex", at: new Date().toISOString(), observedHead: head,
      report: { worktreeId, turnRef, head, title: "本棚の検索", stage: "implementing", ...report } });
    service.tick();
    await service.idle();
  };
  await send({ requestId: "req_first", create: true, expectedRevision: 0 });
  const taskId = service.detail(worktreeId).row.progress!.task!.taskId;
  await send({ requestId: "req_second", taskId, expectedRevision: 1 });
  const page = await browser(t, service);
  const detail = page.locator(".inspector");
  const count = page.locator(".metrics b").nth(1);
  await page.locator("#" + worktreeId).click();
  await send({ requestId: "req_stale", taskId, expectedRevision: 1, stage: "testing" });
  await detail.locator(".candidate-report").waitFor();
  assert.equal(await count.innerText(), "1");
  await checkWidths(page);
  await page.setViewportSize({ width: 390, height: 840 });
  await send({ requestId: "req_third", taskId, expectedRevision: 2, stage: "testing" });
  await detail.locator(".report-history").getByText("報告の競合 ・ 見送り").waitFor();
  assert.equal(await detail.locator(".candidate-report").count(), 0);
  assert.match(await detail.locator(".progress").innerText(), /版3/);
  assert.equal(await count.innerText(), "0");
  await checkWidths(page);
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
  await page.locator("#" + id).click();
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
  await rows.locator(".waiting", { hasText: "報告の判断待ち" }).waitFor();
  await detail.locator(".candidate-report .waiting").waitFor();
  await page.setViewportSize({ width: 390, height: 840 });
  await checkWidths(page);
  await detail.getByText("この報告を採用").click();
  await detail.locator(".next").getByText("再現手順を確認").waitFor();
  await rows.locator(".waiting").waitFor({ state: "detached" });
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
