import { test, type TestContext } from "node:test";
import { strict as assert } from "node:assert";
import { join } from "node:path";
import { userInfo } from "node:os";
import { randomUUID } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { chromium } from "playwright-core";
import { gitLab } from "../../test/git-lab.ts";
import { settings } from "../../src/board/settings.ts";
import { boardService } from "../../src/board/service.ts";
import { openState, aliases } from "../../src/cloud/state.ts";
import { readJob } from "../../src/cloud/graphs.ts";
import { prepare, acknowledge } from "../../src/cloud/queue.ts";
import { eventBatch } from "../../src/cloud/timeline.ts";
import { applyReport } from "../../src/progress/store.ts";
import { applyEvents } from "../../src/activity/store.ts";
import type { Permission } from "../../src/cloud-contract/view.ts";
import { database } from "../functions/src/core.ts";
import { cleanup } from "../functions/src/maintenance.ts";
import { call, fixture, login } from "./client.ts";
import { origin } from "./demo.ts";

async function machine(t: TestContext, token: string, group: string, desk: boolean) {
  let state: ReturnType<typeof openState> | undefined;
  t.after(() => state?.close());
  const lab = gitLab(t);
  const pc = fixture(group);
  const { slotId, deviceId, secret } = pc;
  const db = state = openState(lab.data, deviceId, true);
  const name = desk ? "机" : "ノート";
  const grant: Permission = { slotId, fields: ["title", "branch", "target", "checked", "remaining", "next"],
    options: ["detail", "timeline", "worktreeGraph", "projectGraph", "author", "oid", "refs", "subject"], rows: 2, omitted: 0 };
  const account = { ...pc.body, name, registration: { ...pc.body.registration, v: 2, slots: [grant] } };
  assert.equal((await call(token, "v2/devices", account)).status, 200);
  assert.equal((await call(secret, "v2/pair", { deviceId, slot: grant })).status, 200);
  lab.git(lab.linked, "branch", "-m", "feature/map");
  lab.commit(lab.linked, "地図.txt", desk ? "地図のラベルを調整" : "訪問日を表示");
  lab.commit(lab.main, "日付.txt", "旅程表を追加");
  if (desk) writeFileSync(join(lab.linked, "地図.txt"), "未保存の編集");
  else {
    lab.git(lab.linked, "merge", "--no-ff", "main", "-m", "訪問日と旅程表を統合");
    lab.git(lab.main, "merge", "--ff-only", "feature/map");
    lab.git(lab.main, "tag", "v1.0");
  }
  const config = settings();
  config.save(lab.configs({ name: "旅の手帳" }));
  const service = boardService(lab.db, config, lab.run);
  await service.rescan({});
  const row = service.confirmed().rows.find(r => !r.snapshot.main)!;
  const worktreeId = row.snapshot.worktreeId!, head = row.snapshot.head!;
  const now = Date.now();
  const source = desk ? "codex" : "claude";
  applyEvents(lab.db, (desk ? ["turn.started", "question.asked"] as const : ["turn.started", "turn.stopped"] as const).map((kind, i) => ({
    schemaVersion: 1 as const, eventId: ("evt_journey" + i) as `evt_${string}`, sessionKey: "session_abcdef0123" as const,
    turnRef: "turn_abcdef0123" as const, source, kind, worktreeId, observedAt: new Date(now - 3000 + i * 1000).toISOString(),
  })), new Date(now).toISOString());
  const report = { requestId: "req_journey_" + name.length, create: true, expectedRevision: 0, worktreeId, head,
    title: desk ? "地図ラベルの表示位置" : "訪問日の地図表示", stage: desk ? "implementing" : "awaiting_review",
    next: desk ? "表示位置の回答を待って調整" : "マージ後の表示を確認",
    verification: desk ? { status: "not_run", remaining: "狭い画面での表示" } : { status: "passed", checked: "経路の表示と日付の切り替え" } };
  const first = applyReport(lab.db, source, report, new Date(now).toISOString(), head);
  assert.equal(first.status, "accepted");
  const service2 = boardService(lab.db, config, lab.run);
  await service2.rescan({});
  db.prepare("INSERT INTO binding(slot,project,allow,status,paired) VALUES(?,?,?,'active',1)")
    .run(slotId, row.projectId, JSON.stringify(grant.fields));
  db.prepare("INSERT INTO view_grant VALUES(?,?)").run(slotId, JSON.stringify(grant));
  const board = service2.confirmed();
  const item = prepare(db, lab.db, board, now)!;
  const body = JSON.parse(item.body);
  const res = await call(secret, "v2/sync", body);
  assert.equal(res.status, 200);
  acknowledge(db, lab.db, item, await res.json(), now);
  const batch = eventBatch(db, deviceId)!;
  assert.equal((await call(secret, "v2/events", batch)).status, 200);
  const identify = aliases(db, slotId);
  const placeId = identify(row.id);
  async function publishHistory() {
    const versions = await service2.historyVersions(row.projectId);
    const project = identify("version:project:" + versions.project);
    const places = Object.fromEntries([...versions.places].map(([k, v]) => [identify(k), identify("version:" + identify(k) + ":" + v)]));
    assert.equal((await call(secret, "v2/roots", { deviceId, slotId, project, places })).status, 200);
    const auto = { requestId: randomUUID(), lease: randomUUID(), until: new Date(Date.now() + 30000).toISOString(),
      offset: 0, version: project, slotId, kind: "projectGraph" };
    const page = await readJob(db, service2, auto, deviceId);
    assert.ok(page?.page);
    assert.equal((await call(secret, "v2/first", page)).status, 200);
  }
  await publishHistory();
  const query = { slotId, kind: "worktreeGraph", placeId };
  assert.equal((await call(token, "v2/queries", query)).status, 200);
  const job = (await (await call(secret, "v2/poll", { deviceId })).json()).job;
  const result = await readJob(db, service2, job, deviceId);
  assert.ok(result?.page);
  assert.equal((await call(secret, "v2/pages", result)).status, 200);
  async function revise() {
    db.exec("DELETE FROM milestones");
    for (const revision of [2, 3]) {
      const next = applyReport(lab.db, revision === 2 ? "claude" : "codex", {
        worktreeId, head, requestId: "req_changes_" + revision, taskId: first.taskId,
        expectedRevision: revision - 1, stage: "testing", title: report.title,
        verification: { status: revision === 2 ? "failed" : "passed", checked: "日付と地図の対応" },
      }, new Date().toISOString(), head);
      assert.equal(next.status, "accepted");
    }
    const current = boardService(lab.db, config, lab.run);
    await current.rescan({});
    const tick = Date.now() + 11000;
    const packet = prepare(db, lab.db, current.confirmed(), tick)!;
    const result = await call(secret, "v2/sync", JSON.parse(packet.body));
    assert.equal(result.status, 200);
    acknowledge(db, lab.db, packet, await result.json(), tick);
    const update = eventBatch(db, deviceId)!;
    assert.deepEqual(update.items.filter(i => i.task).map(i => [i.kind, i.task?.revision, i.task?.verification]),
      [["report", 2, "failed"], ["handoff", 3, "passed"]]);
    assert.equal((await call(secret, "v2/events", update)).status, 200);
    assert.equal((await call(secret, "v2/events", update)).status, 200);
  }
  return { deviceId, slotId, head, placeId, lab, revise, publishHistory };
}

test("C18・C27〜C30 旅の手帳の2台を実際の Git から送信して親・時系列・解除を確認", async t => {
  const token = await login();
  const group = (await (await call(token, "groups", { name: "旅の手帳" })).json()).groupId;
  const desk = await machine(t, token, group, true), note = await machine(t, token, group, false);
  assert.notEqual(desk.head, note.head);
  const home = userInfo().homedir;
  const browser = await chromium.launchPersistentContext(join(process.cwd(), "journey"), {
    channel: "chrome", headless: true, locale: "ja-JP", timeout: 15000, hasTouch: true,
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), APPDATA: join(home, "AppData/Roaming") },
  });
  t.after(() => browser.close());
  const view = await browser.newPage();
  const errors: string[] = [], writes: string[] = [];
  view.on("pageerror", e => errors.push(e.name));
  view.on("request", r => {
    if (r.method() === "POST" && r.url().includes("/owner/") && !r.url().endsWith("/v2/queries")) writes.push(r.method());
  });
  view.setDefaultTimeout(10000);
  await view.goto(origin);
  const auth = view.waitForEvent("popup");
  await view.getByText("Google でログイン").click();
  const picker = await auth;
  await picker.bringToFront();
  await picker.waitForLoadState("load");
  await Promise.all([picker.waitForEvent("close", { timeout: 30000 }),
    picker.getByText("demo-owner-only@example.invalid").first().click()]);
  await view.bringToFront();
  const out = join(import.meta.dirname, "../../.local/remote");
  mkdirSync(out, { recursive: true });
  const width = async () => assert.ok(await view.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
  const button = (name: string) => view.getByRole("button", { name, exact: true });
  const rows = view.locator(".work-row");
  await rows.nth(3).waitFor();
  await button("追加のみ").click();
  assert.equal(await rows.count(), 2);
  assert.equal(await view.locator(".projects b").first().textContent(), "2");
  const laptop = rows.filter({ hasText: "ノート" });
  await view.setViewportSize({ width: 1440, height: 980 });
  await laptop.click();
  await view.locator(".journal").getByText(/版 1/).waitFor();
  const activity = rows.filter({ hasText: "机" }).locator(".activity");
  assert.match(await activity.innerText(), /処理中/);
  assert.match(await activity.innerText(), /回答待ち/);
  await width();
  await view.screenshot({ path: join(out, "paired.png") });
  await view.getByLabel("すべての PC").selectOption(desk.deviceId);
  await view.locator(".detail h2").filter({ hasText: "地図ラベルの表示位置" }).waitFor();
  await view.getByRole("searchbox").fill("存在しない条件");
  assert.equal(await view.locator(".detail").count(), 0);
  await button("絞り込みを解除").click();
  await button("追加のみ").click();
  await view.setViewportSize({ width: 390, height: 844 });
  await view.screenshot({ path: join(out, "paired-narrow.png") });
  await button("詳細条件を開く").tap();
  await view.getByLabel("作業段階", { exact: true }).waitFor();
  await button("詳細条件を閉じる").tap();
  await laptop.focus();
  await view.keyboard.press("Enter");
  await button("Git ツリー").tap();
  const tree = view.locator(".detail .commit-list");
  await tree.getByRole("button", { name: /マージコミット/ }).first().tap();
  const parent = view.getByRole("button", { name: /^親2 / });
  await parent.tap();
  await view.locator(".commit-detail h2").filter({ hasText: /旅程表を追加/ }).waitFor();
  await width();
  await view.setViewportSize({ width: 1024, height: 760 });
  await view.goBack();
  await parent.waitFor();
  await view.goBack();
  await tree.waitFor();
  await view.goBack();
  await view.locator(".journal").getByText(/版 1/).waitFor();
  // 明示的に閉じたときは途中のツリーや親コミットへ戻さない。
  await view.setViewportSize({ width: 390, height: 844 });
  await button("Git ツリー").tap();
  await tree.getByRole("button", { name: /マージコミット/ }).first().tap();
  await parent.tap();
  await button("詳細").tap();
  await button("一覧へ戻る").tap();
  await laptop.waitFor();
  await view.waitForFunction(id => !!id && document.activeElement?.id === id, await laptop.getAttribute("id"));
  assert.equal(await button("追加のみ").getAttribute("aria-pressed"), "true");
  await view.keyboard.press("Enter");
  await view.setViewportSize({ width: 1024, height: 760 });
  await button("Git 履歴").click();
  const graphs = view.locator(".comparisons article");
  await graphs.nth(1).locator(".commit-line").first().waitFor();
  await graphs.first().locator(".commit-line").first().waitFor();
  await width();
  assert.equal(await graphs.count(), 2);
  await view.setViewportSize({ width: 1440, height: 920 });
  const right = graphs.filter({ hasText: "ノート" });
  await right.getByRole("button", { name: /マージコミット/ }).first().click();
  await right.getByRole("button", { name: /^親2 / }).waitFor();
  await view.screenshot({ path: join(out, "paired-graph.png") });
  await view.setViewportSize({ width: 390, height: 844 });
  await view.locator(".pc-tabs button").filter({ hasText: "ノート" }).tap();
  await right.getByRole("button", { name: /^親2 / }).tap();
  await right.locator(".commit-detail h2").filter({ hasText: /旅程表を追加/ }).waitFor();
  await width();
  await view.evaluate(() => scrollTo(0, 0));
  await view.screenshot({ path: join(out, "paired-graph-narrow.png") });
  await view.setViewportSize({ width: 1440, height: 920 });
  const left = graphs.filter({ hasText: "机" });
  await left.locator(".commit-line").first().click();
  await right.getByRole("button", { name: "ツリーに戻る" }).click();
  await left.locator(".commit-detail").waitFor();
  await right.locator(".commit-line").first().waitFor();
  await browser.setOffline(true);
  await view.getByRole("alert").filter({ hasText: "閲覧端末" }).waitFor();
  assert.equal(await graphs.count(), 2);
  await browser.setOffline(false);
  await view.getByRole("alert").filter({ hasText: "閲覧端末" }).waitFor({ state: "detached" });
  // タグが変わり新しい先頭を保存した直後に PC が停止。保存済みの版は閲覧できる。
  note.lab.git(note.lab.main, "tag", "v1.1");
  await note.publishHistory();
  const device = database().doc("devices/" + note.deviceId);
  await device.update({ lastSeen: new Date(Date.now() - 86400000).toISOString() });
  await button("再取得").click();
  await right.getByText("ノート · 通信途絶").waitFor();
  await left.getByText("机 · 接続中").waitFor();
  await right.getByText(/履歴が更新されました/).waitFor();
  const updated = right.getByRole("button", { name: /マージコミット.*v1\.1/ });
  assert.equal(await updated.count(), 0);
  await right.getByText("保存済みの先頭を表示").click();
  await updated.waitFor();
  await note.revise();
  await button("再取得").click();
  await right.getByText("ノート · 接続中").waitFor();
  await button("作業に戻る").click();
  const timeline = view.locator(".journal");
  await timeline.getByText(/版 3.*成功/).waitFor();
  assert.equal(await timeline.getByText(/版 2.*失敗/).count(), 1);
  await timeline.getByText(/引き継ぎ/).waitFor();
  await button("Git 履歴").click();
  await call(token, "revoke", { deviceId: note.deviceId });
  await button("再取得").click();
  await right.waitFor({ state: "detached" });
  assert.equal(await graphs.count(), 1);
  assert.equal(note.lab.git(note.lab.linked, "rev-parse", "HEAD"), note.head);
  assert.equal(note.lab.db.prepare("SELECT count(*) AS n FROM reports").get()!.n, 3);
  await call(token, "revoke", { deviceId: desk.deviceId });
  for (let i = 0; i < 3; i++) await cleanup(database(), Date.now(), Date.now() + 10000);
  await button("ログアウト").click();
  assert.equal(await view.locator(".commit-line").count(), 0);
  assert.deepEqual(writes, []);
  assert.deepEqual(errors, []);
});
