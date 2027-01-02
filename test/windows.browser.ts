import assert from "node:assert/strict";
import { mkdirSync, mkdtempDisposableSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { chromium, type Page } from "playwright-core";
import { keyword, samples } from "./board-fixture.ts";
import type { Place } from "../src/windows/protocol.ts";
import type { OutsideSession } from "../src/windows/outside.ts";
import { graphSample } from "./graph-fixture.ts";
import { detail, directory, event, graph, publication, sharedNotice } from "../src/cloud-contract/reader.ts";
import type { SharedBoard } from "../src/windows/reader.ts";
import type { Operation, Status } from "../src/windows/enrollment.ts";

async function sample(t: TestContext, zoom = 1, activity: false | "questions" | "occupied" | "completed" = false, registered = false) {
  const service = activity === "completed" ? samples(t, true, undefined, true) : samples(t, activity);
  const backups: { id: string; at: string }[] = [];
  const profile = mkdtempDisposableSync(join(tmpdir(), "wtb-windows-"));
  mkdirSync(join(profile.path, "Default"));
  writeFileSync(join(profile.path, "Default", "Preferences"), JSON.stringify({
    partition: { default_zoom_level: { x: Math.log(zoom) / Math.log(1.2) } },
  }));
  const browser = await chromium.launchPersistentContext(profile.path, {
    channel: process.env.BOARD_BROWSER ?? "chrome", offline: true, locale: "ja-JP",
    timezoneId: "Asia/Tokyo", viewport: { width: 1440, height: 960 }, reducedMotion: "reduce",
  });
  const page = await browser.newPage();
  page.setDefaultTimeout(7000);
  const errors: string[] = [];
  t.after(async () => { await browser.close(); profile.remove(); assert.deepEqual(errors, []); });
  page.on("pageerror", e => errors.push(e.message));
  await page.route("**/*", route => {
    const url = new URL(route.request().url());
    if (url.origin === "https://tauri.localhost" && /^\/(?:assets\/[\w.-]+)?$/.test(url.pathname)) {
      return route.fulfill({ path: resolve("src-tauri/web", url.pathname.slice(1) || "index.html") });
    }
    errors.push("外部通信");
    return route.abort();
  });
  let generation = "a", sequence = 1, picks = 0;
  const opened = Promise.withResolvers<object>();
  const calls: { op: string; input: object }[] = [];
  const outside: OutsideSession[] = [];
  const cleanup = { phase: "cancel", ids: [] as string[] };
  const agents = { state: "add", result: "saved", automatic: false, update: "" };
  const samplePeer = { pc: "10000000-0000-4000-8000-000000000002", name: "ノート", status: "接続済み",
    fingerprint: "437B2185 D804821A 5ACF1760 8B82A0FE 477FC9C1 6F2034A0 B8095295 618370AC",
    reports: [], choices: { text: false, history: false, projects: [] },
    endpoint: { role: "listen" as const, local: "192.168.1.10", remote: "192.168.1.20", port: 47821 } };
  const sharing: Status = { ready: true, active: true, enabled: false, state: "共有オフ", name: "デスク",
    fingerprint: "8532AB81 96E2CF15 5BEC7102 AD580208 47A5D354 CC345500 B908F8C7 C351BD32",
    message: "", peers: [samplePeer], addresses: [{ name: "イーサネット", ip: "192.168.1.10" }] };
  const data = JSON.parse(readFileSync("docs/windows-reader-v3.json", "utf8"));
  const shared: SharedBoard = { now: Date.parse(data.pulse.receivedAt), state: "受信中", slots: [] };
  const base = directory.parse(data.directory).slots[0]!;
  for (const [i, name] of ["デスク", "ノート", "作業室"].entries()) {
    const pc = i + base.pc.slice(1), slot = (i + 3) + base.slot.slice(1);
    const view = publication.parse(data.view);
    view.pc = pc;
    view.version = view.version.replace(base.slot, slot);
    const row = view.rows[0]!;
    if (i !== 0) view.noticeHead = null;
    if (i === 1) {
      row.attention = "awaiting_review";
      row.task!.stage = "awaiting_review";
      row.task!.source = "claude";
      row.task!.verification = "passed";
      row.activity = [];
      row.text!.next = "変更内容のレビュー";
      row.text!.title = "旅程の印刷プレビュー";
      row.text!.checked = "用紙サイズと余白の切り替え";
      delete row.text!.remaining;
    } else if (i === 2) {
      row.text!.title = "乗り換え案内";
      row.text!.branch = "feature/transfer";
      row.text!.next = "乗車時刻を確認";
      row.git.state = "included";
      row.git.reason = "ancestor";
    }
    shared.slots.push({ ...base, pc, slot, group: slot, name, view, online: true, source: "共有", problem: "",
      lastSeen: i === 2 ? "2026-12-30T23:54:00.000Z" : data.pulse.receivedAt });
  }
  const own = shared.slots[0]!;
  const device = registered ? { pc: own.pc, name: own.name, generation: own.generation } : undefined;
  if (device) own.source = "共有停止中";
  await page.exposeFunction("sampleCommand", (op: string, input: {
    history?: boolean; id: string; scope?: { head: string }; generation: string;
    project: string | null; change: object; places: Place[]; offset: number;
  }) => {
    calls.push({ op, input });
    if (op === "open_memo_link") { opened.resolve(input); return; }
    if (op === "set_unsaved") return;
    if (op === "startup_status") return false;
    if (op === "list_places") return { ...service.list(!!input.history), generation, sequence, git: true, revision: 0, device, outside,
      node: "24", sqlite: "3", sharing: sharing.state, agentUpdate: agents.update };
    if (op === "pick_folder") return picks++ ? "D:/架空/新しい 旅" : null;
    if (op === "rescan") return;
    assert.equal(input.generation, generation);
    if (op === "manage_sharing") {
      const action = (input as unknown as { operation: Operation }).operation;
      if (action.action === "setup") { sharing.ready = true; sharing.name = action.name; }
      if (action.action === "inspect") return { ...sharing, candidate: { ...samplePeer, token: samplePeer.pc } };
      if (action.action === "export") return { ...sharing, message: "WorktreeBoard.peer を作成しました。" };
      if (action.action === "approve") sharing.peers.push({ ...samplePeer, endpoint: action.endpoint });
      if (action.action === "address") sharing.peers[0]!.endpoint = action.endpoint;
      if (action.action === "remove") sharing.peers = sharing.peers.filter(p => p.pc !== action.pc);
      if (action.action === "save") sharing.peers[0]!.choices = action.choices;
      if (action.action === "connect" || action.action === "disconnect") sharing.active = action.action === "connect";
      if (action.action === "pause" || action.action === "resume") sharing.enabled = action.action === "resume";
      sharing.state = !sharing.ready ? "未設定" : sharing.enabled ? "共有中" : "共有オフ";
      return sharing;
    }
    if (op === "change_reader") return;
    if (op === "read_shared") return { ...shared, revision: 1, more: false };
    if (op === "read_shared_detail") {
      const slot = shared.slots.find(s => s.slot === (input as unknown as { slot: string }).slot)!;
      return { ...detail.parse(data.detail).details[0], activity: slot.view!.rows[0]!.activity };
    }
    if (op === "read_timeline") return { items: [event.parse(data.event).item], next: null, expiresAt: data.event.expiresAt };
    if (op === "read_notices") {
      const { slot, version } = input as unknown as { slot: string; version: string };
      const s = shared.slots.find(s => s.slot === slot)!;
      assert.equal(version, s.view!.version);
      const item = sharedNotice.parse({ ...data.notice, slot, pc: s.pc, version });
      const older = { ...item, id: "b".repeat(64), readAt: item.createdAt,
        signal: { ...item.signal, id: "90000000-0000-4000-8000-000000000001", stage: "awaiting_review",
          revision: 1, verification: "partial", kind: "awaiting_review", occurredAt: "2026-12-30T23:40:00.000Z" } };
      return { items: [item, sharedNotice.parse(older)], next: null };
    }
    if (op === "read_graph") {
      const query = (input as unknown as { query: { slot: string; version: string } }).query;
      return { ...graph.parse(data.graph), ...query };
    }
    if (op === "list_memos") return service.memos.list(input.project, 100, input.offset);
    if (op === "change_memo") return service.memos.change(input.project, input.change, 100);
    if (op === "list_backups") return backups;
    if (op === "create_backup") {
      backups.push({ id: "sample", at: "2026-12-31T01:00:00Z" });
      return { dir: "D:/架空/控え", id: "sample" };
    }
    if (op === "restore_backup") return { dir: "D:/架空/復旧先" };
    if (op === "set_inactivity" || op === "set_retention" || op === "archive_task") return;
    if (op === "preview_cleanup") cleanup.ids = input.places.map(p => p.id);
    if (op === "preview_cleanup") return {
      confirmation: "sample", items: input.places.map(p => {
        const row = service.detail(p.id).row;
        return { ...p, path: row.snapshot.path, project: "試験用", branch: row.snapshot.branch, stage: "done",
          warnings: ["Codex の稼働通知にエラーがあります（受信箱への保存失敗）。"], integrated: true, ignored: 1, bytes: 5023, examples: ["試験用.tmp"],
          blocked: null, sessions: [], canDeleteBranch: true };
      }),
    };
    if (op === "confirm_cleanup" || op === "cleanup_status") {
      if (cleanup.phase === "cancel") return null;
      const total = cleanup.ids.length;
      const done = cleanup.phase === "done";
      return { id: "sample", total, phase: cleanup.phase, completed: done ? total : 0,
        ...(done && { result: { results: cleanup.ids.map(id => ({ id, removed: true, branchRemoved: false, error: null })), refreshFailed: false } }) };
    }
    if (op === "open_integration") return;
    if (op === "auto_relocate" && "enabled" in input) { agents.automatic = !!input.enabled; return; }
    if (op === "preview_integration" && "connect" in input) {
      const entries = ["codex", "claude"].filter(p => input.connect === "all" || input.connect === p)
        .flatMap(product => ["hooks", product === "claude" ? "userMcp" : "mcp"].map(kind => ({
          product, kind, state: agents.state, editable: agents.state !== "add",
          file: "D:/架空/設定/" + (product === "codex" ? (kind === "hooks" ? ".codex/hooks.json" : ".codex/config.toml") :
            kind === "hooks" ? ".claude/settings.json" : ".claude.json"),
        })));
      return { entries, automatic: agents.automatic, token: ["add", "switch", "relocate"].includes(agents.state) ? "group" : undefined };
    }
    if (op === "apply_integration" && "token" in input && input.token === "group") {
      if (agents.result === "saved") agents.state = "ready";
      const backups = ["hooks.json", "config.toml", "settings.json", ".claude.json"]
        .slice(0, agents.result === "restored" ? 3 : 4).map(name => name + ".wtb-sample.bak");
      return { state: agents.result, backups, failed: [],
        ...(agents.result === "restored" && { issue: { file: "settings.json", reason: "locked" } }) };
    }
    if (op === "preview_integration") return { token: "test", file: "D:/架空/設定/hooks.json",
      changed: ["UserPromptSubmit", "Stop"], review: [], remove: "backup" in input,
      backups: ["hooks.json.wtb-" + "a".repeat(32) + "-" + "b".repeat(36) + ".bak"],
      definition: { hooks: [{ command: "D:/架空/連携コマンド" }] } };
    if (op === "apply_integration") return "控え.bak";
    if (["correct_report", "change_link", "change_question"].includes(op)) return;
    if (op === "read_place") return service.detail(input.id);
    if (op === "open_chat") {
      if ("outside" in input && input.outside === "2" && !("choice" in input)) return {
        reason: "missing", liveCount: 3, historyCount: 12,
        choices: ["印刷プレビューの調整", "旅程を日ごとに並べ替える"].map((title, i) => ({
          title, token: String(i).repeat(64), at: "2027-01-01T00:1" + (8 - i) + ":00.000Z",
        })),
      };
      return;
    }
    if (op === "list_commits") {
      const page = graphSample();
      if (input.scope?.head) page.commits[0]!.id = input.scope.head;
      return page;
    }
    if (op === "add_project" || op === "edit_project") return;
    if (op === "recheck_place") return { target: "main", observedAt: "2026-12-31T01:00:00Z", integration: { state: "same", reason: "same" } };
    errors.push(op);
  });
  await page.addInitScript(() => {
    const match = window.matchMedia.bind(window);
    window.matchMedia = query => {
      if (query.includes("prefers-reduced-motion")) throw new Error("Windows の動作軽減設定を参照しました");
      return match(query);
    };
    localStorage.setItem("board.motion", "off");
    const callbacks: ((data: unknown) => void)[] = [];
    const handlers = new Map<string, number>();
    Object.assign(window, {
      __TAURI_EVENT_PLUGIN_INTERNALS__: { unregisterListener() {} },
      __TAURI_INTERNALS__: {
        transformCallback: (callback: (data: unknown) => void) => callbacks.push(callback) - 1,
        async invoke(op: string, args: { event: string; handler: number; input?: object }) {
          if (op === "plugin:event|listen") { handlers.set(args.event, args.handler); return args.handler; }
          if (op === "plugin:event|unlisten") return;
          if (op === "list_places" && handlers.size !== 3) throw new Error("購読前に一覧取得");
          if (op === "open_chat" && document.body.dataset.missingChat) throw "チャットを特定できません。";
          return (window as unknown as { sampleCommand: (op: string, input: object) => Promise<unknown> }).sampleCommand(op, args?.input ?? args ?? {});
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
  async function change(next: string, n: number) {
    generation = next;
    sequence = n;
    await emit("places-changed", { generation, sequence, ids: [] });
  }
  await page.goto("https://tauri.localhost/");
  await page.getByRole("searchbox").waitFor();
  assert.equal(await page.evaluate(() => devicePixelRatio), zoom);
  return { page, calls, service, emit, change, shared, sharing, agents, outside, cleanup, opened: opened.promise };
}

async function fits(page: Page) {
  await page.waitForFunction(() => document.documentElement.scrollWidth <= innerWidth &&
    [...document.querySelectorAll(".panel.list, .reader-notices, .cleanup-notice, aside, dialog[open], .setting-panel")].every(e => e.scrollWidth <= e.clientWidth + 1));
}

test("登録外のフォルダを広幅・狭幅で確認し、Git ルートを引き継いで登録する", async t => {
  const { page, outside, calls, change } = await sample(t);
  const tab = page.getByRole("button", { name: /^登録外/ });
  await tab.click();
  await page.getByText("登録外の通知はまだありません").waitFor();
  const root = "D:/試作/旅のしおり";
  const base: OutsideSession = { id: "1", source: "codex", key: "3a2b851e", state: "running", parent: null,
    cwd: root + "/アプリ", root, at: "2027-01-01T00:21:00.000Z", missingReport: false, kind: "tool.used" };
  outside.push(base, { ...base, id: "2", source: "claude", key: "a9e10c62", state: "permission", kind: "permission.requested" },
    { ...base, id: "3", key: "b17a8709", root: null, cwd: "D:/作業メモ/写真の整理", state: "awaiting_answer",
      kind: "question.waiting", at: "2027-01-01T00:16:00.000Z" },
    { ...base, id: "4", key: "526a27c3", source: "claude", root: "D:/試作/音声ノート", cwd: "D:/試作/音声ノート",
      state: "stopped", kind: "turn.stopped", at: "2027-01-01T00:12:00.000Z" });
  await change("a", 2);
  await page.getByText("3 フォルダ・4 セッション").waitFor();
  const register = page.getByRole("button", { name: "プロジェクトに登録" });
  assert.equal(await register.count(), 2);
  await page.mouse.move(0, 0);
  for (const width of [1440, 960, 390, 320]) {
    await page.setViewportSize({ width, height: 960 });
    await fits(page);
    if ((width === 1440 || width === 390) && process.env.BOARD_OUTSIDE_IMAGES === "1") {
      await page.screenshot({ path: "docs/windows-outside" + (width === 390 ? "-narrow" : "") + ".png" });
    }
  }
  await page.getByLabel("処理中・待ちのみ").check();
  assert.equal(await register.count(), 1);
  await page.getByRole("searchbox").fill("写真");
  assert.equal(await register.count(), 0);
  await page.getByRole("button", { name: "チャットを開く" }).click();
  assert.deepEqual(calls.find(c => c.op === "open_chat")?.input, { generation: "a", outside: "3" });
  await page.getByRole("searchbox").fill("");
    const claude = page.locator(".outside-session").filter({ hasText: "Claude" }).getByRole("button");
    await claude.click();
    const picker = page.getByRole("dialog", { name: "Claude のチャット" });
    await picker.getByText("同じ作業場所の候補").waitFor();
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 860 });
      await fits(page);
      if (process.env.BOARD_PICKER_IMAGES === "1" && width !== 320) {
        await page.screenshot({ path: "docs/windows-chat-picker" + (width === 390 ? "-narrow" : "") + ".png" });
      }
    }
    await page.keyboard.press("Escape");
    await picker.waitFor({ state: "hidden" });
    assert.ok(!calls.some(c => c.op === "open_chat" && "choice" in c.input));
    await claude.click();
    await picker.getByRole("button", { name: /旅程を日ごとに/ }).click();
    await picker.waitFor({ state: "hidden" });
    assert.deepEqual(calls.find(c => c.op === "open_chat" && "choice" in c.input)?.input,
      { generation: "a", outside: "2", choice: "1".repeat(64) });
  await register.click();
  assert.equal(await page.locator("input[name=path]").inputValue(), root);
  assert.ok(await page.getByLabel(/この PC のみ/).isChecked());
  await page.locator("input[name=name]").fill("旅行");
  await page.keyboard.press("Escape");
  assert.ok(!calls.some(c => c.op === "add_project"));
  await register.click();
  await page.getByRole("button", { name: "登録して走査" }).click();
  await page.getByRole("heading", { name: "ワークツリー" }).waitFor();
  assert.deepEqual(calls.find(c => c.op === "add_project")?.input,
    { generation: "a", revision: 0, project: { path: root, name: "旅行", localOnly: true } });
  await page.getByRole("button", { name: "メニュー", exact: true }).click();
  await tab.click();
  await page.getByRole("heading", { name: "登録外" }).waitFor();
});

test("T04 メインのリモート追跡先と進み・遅れを一覧と詳細に表示する", async t => {
  const { page, service, change } = await sample(t);
  const main = service.list(false).rows.filter(r => r.snapshot.main);
  const distances = [{ ahead: 2, behind: 1 }, { ahead: 3, behind: 0 }, { ahead: 0, behind: 4 }, { ahead: 0, behind: 0 }];
  for (const [i, row] of main.entries()) {
    const s = row.snapshot;
    s.tracking = { name: i ? "origin/" + s.branch : "team/stable", head: i === 3 ? s.head : "b".repeat(40),
      distance: distances[i]! };
  }
  await change("a", 2);
  const rows = page.locator(".row .tracking");
  await rows.nth(3).waitFor();
  assert.equal(await rows.count(), 4);
  await page.getByRole("button", { name: "メインのみ" }).click();
  for (const label of ["2件進み・1件遅れ", "3件進み", "4件遅れ", "一致"]) {
    assert.equal(await rows.filter({ hasText: label }).count(), 1);
  }
  const first = rows.filter({ hasText: "team/stable" });
  await first.click();
  const detail = page.locator("aside .tracking");
  await detail.filter({ hasText: "team/stable" }).waitFor();
  assert.match(await detail.innerText(), /2件進み・1件遅れ[\s\S]*最後に取得/);
  await fits(page);
  if (process.env.BOARD_TRACKING_IMAGES === "1") await page.screenshot({ path: "docs/windows-tracking.png" });
  await page.getByRole("button", { name: "詳細を閉じる" }).click();
  for (const width of [1024, 390, 320]) {
    await page.setViewportSize({ width, height: 920 });
    await fits(page);
    if (width === 390 && process.env.BOARD_TRACKING_IMAGES === "1") await page.screenshot({ path: "docs/windows-tracking-narrow.png" });
    await first.click();
    await detail.filter({ hasText: "2件進み・1件遅れ" }).waitFor();
    await fits(page);
    await page.keyboard.press("Escape");
    await page.locator(".row:focus").waitFor();
  }
  main[0]!.snapshot.tracking = { name: "team/" + "長い名前".repeat(25), head: null };
  main[1]!.snapshot.tracking = { name: "origin/main", head: "a".repeat(40) };
  delete main[2]!.snapshot.tracking;
  await change("a", 3);
  await rows.filter({ hasText: "未取得" }).waitFor();
  assert.equal(await rows.count(), 3);
  assert.equal(await rows.filter({ hasText: "差分不明" }).count(), 1);
  await fits(page);
  await page.getByRole("searchbox").fill("origin/main 差分不明");
  assert.equal(await rows.count(), 1);
});

test("T04 動作軽減が有効で旧設定がオフでも処理中と対応待ちを常に動かす", async t => {
  const { page } = await sample(t, 1, "questions");
  const working = page.locator(".row .working").first();
  const waiting = page.locator(".row .waiting").first();
  const frame = (el: Element) => {
    const style = getComputedStyle(el, "::before");
    return [style.animationName, style.transform, style.opacity];
  };
  for (const reducedMotion of ["reduce", "no-preference"] as const) {
    await page.emulateMedia({ reducedMotion });
    assert.equal(await page.getByLabel("状態の動き").count(), 0);
    const start = await working.evaluate(frame);
    const pulse = await waiting.evaluate(frame);
    assert.equal(start[0], "sweep");
    assert.equal(pulse[0], "breathe");
    await page.waitForTimeout(180);
    assert.notEqual((await working.evaluate(frame))[1], start[1]);
    assert.notEqual((await waiting.evaluate(frame))[2], pulse[2]);
  }
  await page.locator(".rail button").filter({ hasText: "作業履歴" }).click();
  await page.locator('.desktop[data-motion="off"]').waitFor();
  assert.equal(await page.evaluate(() => localStorage.getItem("board.motion")), "off");
});

test("T04 一覧の条件、背景通知、欠番、世代交代、IME とキーボード操作", async t => {
  const { page, service, change, calls } = await sample(t);
  const rows = page.locator("button.row");
  const search = page.getByRole("searchbox");
  await page.locator("aside h2").waitFor();
  assert.equal(await rows.count(), 104);
  assert.match(await page.locator("aside").innerText(), /競合/);
  if (process.env.BOARD_WINDOWS_IMAGES === "1") await page.screenshot({ path: "docs/windows-w1.png" });
  await search.fill(keyword);
  await page.locator("aside h2").filter({ hasText: keyword }).waitFor();
  assert.equal(await rows.count(), 1);
  const row = service.list(false).rows.find(r => r.snapshot.subject?.includes(keyword))!;
  row.snapshot.subject = "別の件名に更新";
  await change("a", 5);
  await page.locator("aside h2").filter({ hasText: row.snapshot.subject }).waitFor();
  assert.match(await page.locator("aside").innerText(), /表示条件から外れ/);
  await search.fill("該当なし");
  await page.locator("aside").waitFor({ state: "hidden" });
  const session = await page.context().newCDPSession(page);
  await search.fill("");
  await session.send("Input.imeSetComposition", { text: "りょてい", selectionStart: 4, selectionEnd: 4 });
  await session.send("Input.insertText", { text: "旅程表に移動時間" });
  await page.locator("aside h2").filter({ hasText: "旅程表" }).waitFor();
  await change("b", 1);
  await page.getByRole("button", { name: "Git ツリー" }).click();
  await page.locator(".commit-line").first().click();
  await page.getByText("第2親").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".commit-line").first().waitFor();
  assert.ok(calls.some(c => c.op === "list_commits" && "scope" in c.input));
  await page.getByRole("button", { name: "詳細を閉じる" }).click();
  await search.fill("");
  await rows.nth(103).waitFor();
  assert.ok(await search.evaluate(e => e.matches(":focus")));
  assert.equal(await page.locator("aside").count(), 0);
  await rows.first().focus();
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.locator("aside .inspector-head button:focus").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".row:focus").waitFor();
  assert.ok(await rows.nth(1).evaluate(e => e.matches(":focus")));
  await page.getByRole("button", { name: "メインのみ" }).click();
  await page.reload();
  await page.getByRole("searchbox").waitFor();
  assert.equal(await rows.count(), 4);
  assert.equal(await page.getByRole("button", { name: "ワークツリーを削除" }).count(), 0);
});

test("T04 画面幅をまたいで選択・比較先の入力・一覧の位置とフォーカスを保つ", async t => {
  const { page } = await sample(t);
  const rows = page.locator("button.row");
  await page.locator("aside h2").waitFor();
  await page.getByText("比較先を変更", { exact: true }).click();
  const target = page.getByLabel("この作業場所の比較先");
  await target.fill("作業中");
  for (const width of [1440, 1201, 1024, 851, 850, 720, 390, 320, 1440]) {
    await page.setViewportSize({ width, height: 844 });
    await fits(page);
    assert.equal(await target.inputValue(), "作業中");
    assert.equal(await page.locator(".rail").isVisible(), width > 850);
  }
  await page.getByRole("button", { name: "詳細を閉じる" }).click();
  for (const width of [1024, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await fits(page);
    if (width === 390 && process.env.BOARD_WINDOWS_IMAGES === "1") await page.screenshot({ path: "docs/windows-w1-narrow.png" });
    await rows.nth(12).scrollIntoViewIfNeeded();
    const scroll = await page.evaluate(() => scrollY);
    await rows.nth(12).click();
    await page.locator("aside h2").waitFor();
    await fits(page);
    if (width === 390) await page.getByRole("button", { name: "一覧に戻る" }).click();
    else await page.keyboard.press("Escape");
    await page.locator(".row:focus").waitFor();
    assert.ok(await rows.nth(12).evaluate(e => e.matches(":focus")));
    assert.equal(await page.evaluate(() => scrollY), scroll);
    await page.evaluate(() => scrollTo(0, 0));
  }
  await page.getByRole("button", { name: "メニュー" }).click();
  await page.getByRole("button", { name: "Git 履歴", exact: true }).click();
  await page.locator(".commit-line").first().click();
  await page.getByText("第2親").waitFor();
  await page.keyboard.press("Escape");
  await page.locator(".commit-line:focus").waitFor();
});

test("T01・T04 登録前の入力・キャンセル・監視停止と復帰、設定の保存と解除", async t => {
  const { page, emit, calls } = await sample(t);
  const add = page.getByRole("button", { name: "プロジェクトを追加", exact: true });
  await add.click();
  const folder = page.locator("input[name=path]");
  await folder.fill("D:/手入力");
  assert.equal(await page.getByLabel(/この PC のみ/).count(), 1);
  const pick = page.getByRole("button", { name: "フォルダを選択" });
  await pick.click();
  await pick.waitFor();
  assert.equal(await folder.inputValue(), "D:/手入力");
  await pick.click();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>("input[name=path]")?.value === "D:/架空/新しい 旅");
  await page.locator("dialog input[name=name]").fill("旅の予定");
  await page.keyboard.press("Escape");
  await add.click();
  await emit("monitor", "stopped");
  await page.locator("main").getByText("監視停止", { exact: true }).waitFor();
  assert.equal(await page.locator(".row").count(), 0);
  await emit("monitor", "ready");
  await page.locator(".row").first().waitFor();
  assert.equal(await folder.inputValue(), "D:/架空/新しい 旅");
  await page.getByRole("button", { name: "登録して走査" }).click();
  await page.locator("dialog").waitFor({ state: "hidden" });
  assert.deepEqual(calls.find(c => c.op === "add_project")?.input,
    { generation: "a", revision: 0, project: { path: "D:/架空/新しい 旅", name: "旅の予定" } });
  const settings = page.getByRole("button", { name: "プロジェクト設定" });
  await settings.click();
  await page.locator("dialog input[name=target]").fill("develop");
  assert.equal(await page.getByLabel(/この PC のみ/).count(), 1);
  await page.locator("dialog").getByRole("button", { name: "保存して再取得" }).click();
  await settings.click();
  await page.getByText("登録を解除…").click();
  await page.getByText("登録を解除する").click();
  await page.locator("dialog").waitFor({ state: "hidden" });
  assert.equal(calls.filter(c => c.op === "edit_project").length, 2);
  await page.getByRole("button", { name: "作業履歴" }).click();
  await page.getByText("現在の比較先と再照合").click();
  await page.getByRole("heading", { name: /再照合 ・/ }).waitFor();
  assert.ok(calls.some(c => c.op === "recheck_place"));
});

test("登録済みのフォルダを広幅・狭幅で変更して送信する", async t => {
  const { page, calls } = await sample(t);
  await page.getByRole("button", { name: "プロジェクト設定" }).click();
  const dialog = page.getByRole("dialog");
  const folder = dialog.getByLabel(/絶対パス/);
  const pick = dialog.getByRole("button", { name: "フォルダを選択" });
  await dialog.getByLabel("操作するプロジェクト").selectOption({ label: "旅の手帳" });
  assert.match(await folder.inputValue(), /旅の手帳$/);
  await folder.fill("D:/架空/新しい手帳");
  await pick.click();
  await pick.waitFor();
  assert.equal(await folder.inputValue(), "D:/架空/新しい手帳");
  await pick.click();
  await pick.waitFor();
  assert.equal(await folder.inputValue(), "D:/架空/新しい 旅");
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 920 });
    await fits(page);
    if (process.env.BOARD_WINDOWS_IMAGES === "1" && width !== 320) {
      await page.screenshot({ path: "docs/project-folder-" + width + ".png" });
    }
  }
  await dialog.getByRole("button", { name: "保存して再取得" }).click();
  await dialog.waitFor({ state: "hidden" });
  const edit = calls.find(c => c.op === "edit_project")?.input;
  assert.ok(edit && "patch" in edit);
  assert.deepEqual(edit.patch,
    { name: "旅の手帳", target: "main", localOnly: false, path: "D:/架空/新しい 旅" });
});

test("T04 200% で長い件名と Git ツリーを読み、幅変更後も詳細を保持する", async t => {
  const { page } = await sample(t, 2);
  await page.getByRole("searchbox").fill(keyword);
  await page.locator("button.row").first().click();
  await page.locator("aside h2").filter({ hasText: keyword }).waitFor();
  await page.getByRole("button", { name: "Git ツリー" }).click();
  for (const width of [1440, 2600, 780, 640]) {
    await page.setViewportSize({ width, height: 980 });
    await fits(page);
    await page.locator(".commit-line").first().waitFor();
  }
});

test("T05 連携先の更新と起動時の選択、要確認からメモ帳を開いて再確認する", async t => {
  const { page, calls, agents, change } = await sample(t, 1, "questions");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  agents.update = "review";
  agents.state = "relocate";
  await change("a", 2);
  await button("連携設定を開く").click();
  await button("すべての連携先を更新").waitFor();
  const automatic = page.getByLabel("起動時にインストール先の変更を反映する");
  assert.equal(await automatic.isChecked(), false);
  await automatic.click();
  await page.waitForFunction(() => document.querySelector<HTMLInputElement>(".auto-relocate input")?.checked);
  assert.ok(agents.automatic);
  const row = page.locator(".agent-links details").first();
  await row.locator("summary").click();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 960 : 844 });
    await fits(page);
    if (process.env.BOARD_CONNECT_IMAGES === "1" && width !== 320) {
      await page.screenshot({ path: width === 1440 ? "docs/windows-relocate.png" : "docs/windows-relocate-narrow.png" });
    }
  }
  await button("すべての連携先を更新").click();
  await page.locator(".agent-links .ready").nth(3).waitFor();
  agents.state = "review";
  await button("再確認").click();
  await page.locator(".agent-links .review").nth(3).waitFor();
  await row.locator("summary").click();
  await button("メモ帳で開く").click();
  await page.getByText(/編集を保存したら/).waitFor();
  assert.deepEqual(calls.find(c => c.op === "open_integration")?.input, { generation: "a", product: "codex", kind: "hooks" });
  await fits(page);
  agents.state = "ready";
  await button("再確認").click();
  await page.locator(".agent-links .ready").nth(3).waitFor();
  assert.equal(await automatic.isChecked(), true);
  assert.equal(calls.filter(c => c.op === "apply_integration").length, 1);
});

test("T05 一括接続の初回と旧版、競合と復元、製品別の設定を確認する", async t => {
  const { page, calls, agents } = await sample(t, 1, "questions");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("プロジェクト設定").click();
  await button("連携").click();
  await button("すべて接続する").waitFor();
  assert.equal(await page.getByText("未設定", { exact: true }).count(), 4);
  assert.ok(!calls.some(c => c.op === "apply_integration"));
  if (process.env.BOARD_CONNECT_IMAGES === "1") await page.screenshot({ path: "docs/windows-connect.png" });
  await button("すべて接続する").click();
  await page.getByText("連携設定を保存しました。").waitFor();
  await page.locator(".agent-links .ready").nth(3).waitFor();
  assert.equal(calls.filter(c => c.op === "apply_integration").length, 1);
  assert.deepEqual(calls.find(c => c.op === "apply_integration")?.input, { generation: "a", token: "group" });
  agents.state = "switch";
  await button("再確認").click();
  await button("すべて Windows 版に切り替える").waitFor();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 960 : 844 });
    await fits(page);
    await page.locator(".agent-links .switch").nth(3).waitFor();
    if (width === 390 && process.env.BOARD_CONNECT_IMAGES === "1") {
      await page.screenshot({ path: "docs/windows-connect-narrow.png" });
    }
  }
  agents.result = "restored";
  await button("すべて Windows 版に切り替える").click();
  await page.getByText(/元に戻しました/).waitFor();
  const warning = page.locator(".connect-result [role=alert]");
  assert.match(await warning.innerText(), /settings\.json.*別のアプリが使用中/);
  await page.getByText("変更前の控え（3件）").waitFor();
  for (const width of [320, 390, 1440]) {
    await page.setViewportSize({ width, height: width === 1440 ? 960 : 844 });
    await fits(page);
    await warning.scrollIntoViewIfNeeded();
    if (width === 1440 && process.env.BOARD_CONNECT_IMAGES === "1") {
      await page.screenshot({ path: "docs/windows-connect-busy.png" });
    }
  }
  agents.state = "review";
  await button("再確認").click();
  await page.getByText(/要確認の設定/).waitFor();
  assert.equal(await button("すべて Windows 版に切り替える").count(), 0);
  agents.state = "add";
  await page.getByLabel("接続する製品").selectOption("claude");
  await button("接続する").waitFor();
  assert.equal(await page.locator(".agent-links details").count(), 2);
  await page.getByRole("combobox", { name: "製品", exact: true }).selectOption("claude");
  await page.getByLabel("連携の種類").selectOption("userMcp");
  await button("設定を確認").click();
  await page.getByText(/架空\/設定\/hooks/).waitFor();
  assert.ok(calls.some(c => "kind" in c.input && c.input.kind === "userMcp"));
  await fits(page);
});

test("T05 設定の差分と解除、診断、操作待ち、進捗の訂正を広幅と狭幅で確認する", async t => {
  const { page, calls } = await sample(t, 1, "questions");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  const search = page.getByRole("searchbox");
  await search.fill("本棚の並び順");
  await page.locator("aside h2").filter({ hasText: "本棚の並び順" }).waitFor();
  await page.locator("aside").getByText(/並べ替えの単体試験/).first().waitFor();
  await search.fill("");
  await page.locator("button.row").nth(12).waitFor();
  await fits(page);
  if (process.env.BOARD_WINDOWS_IMAGES === "1") await page.screenshot({ path: "docs/windows-w2.png" });
  await button("報告を訂正").click();
  await page.locator(".report-form input[name=title]").fill("本棚の順序");
  await button("訂正を保存").click();
  await page.getByText("記録しました。").waitFor();
  assert.match(JSON.stringify(calls.find(c => c.op === "correct_report")), /本棚の順序/);
  await button("連携診断").click();
  await page.getByRole("heading", { name: "連携診断" }).waitFor();
  await button("診断を閉じる").click();
  await search.fill("録音の保存先");
  await page.locator("button.row").first().click();
  await button("対応済みにする").click();
  assert.ok(calls.some(c => c.op === "change_question" && "handled" in c.input && c.input.handled));
  await page.setViewportSize({ width: 320, height: 720 });
  await fits(page);
  await button("一覧に戻る").click();
  await button("プロジェクト設定").click();
  await button("連携").click();
  await button("設定を確認").click();
  await page.locator(".agent-settings summary").filter({ hasText: "定義を表示" }).click();
  await fits(page);
  assert.ok(!calls.some(c => c.op === "apply_integration"));
  await button("確認した項目を追加").click();
  await page.getByText(/控え.bak/).waitFor();
  await button("設定を確認").click();
  await page.getByLabel("操作を選択").selectOption({ index: 1 });
  await fits(page);
  await button("確認した項目を解除").click();
  await page.getByText(/控え.bak/).waitFor();
  assert.equal(calls.filter(c => c.op === "apply_integration").length, 2);
  assert.deepEqual(calls.find(c => c.op === "apply_integration")?.input, { generation: "a", token: "test" });
});

test("手元の作業段階・稼働・報告履歴から個別のチャットを指定する", async t => {
  const { page, calls } = await sample(t, 1, "questions");
  const row = page.locator("button.row").filter({ hasText: "本棚の並び順" });
  await row.locator("strong").click();
  await page.locator(".sessions .chat-action button").nth(1).waitFor();
  const chats = () => calls.filter(c => c.op === "open_chat").map(c => c.input as { id: string; target: object });
  assert.deepEqual(chats(), []);
  await row.locator(".stage").click();
  await row.locator(".activity-item").filter({ hasText: "Codex" }).click();
  await page.locator(".progress .chat-action button").click();
  await page.locator(".sessions .chat-action button").filter({ hasText: "Codex" }).click();
  await page.locator(".report-history .chat-action button").click();
  await page.locator("aside").evaluate(e => { e.scrollTop = 0; });
  const results = chats();
  assert.equal(results.length, 5);
  assert.deepEqual(results[0], results[2]);
  assert.deepEqual(results[1], results[3]);
  assert.match(JSON.stringify(results[0]!.target), /"revision":1/);
  assert.match(JSON.stringify(results[1]!.target), /"source":"codex"/);
  assert.deepEqual(results[4]!.target, { requestId: "req_sample_3" });
  assert.doesNotMatch(JSON.stringify(results), /codex:|claude:|session_id/);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 960 : 860 });
    await fits(page);
    if (process.env.BOARD_CHAT_IMAGES === "1" && width !== 320) {
      await page.screenshot({ path: "docs/windows-chat" + (width === 390 ? "-narrow" : "") + ".png" });
    }
  }
  await page.evaluate(() => { document.body.dataset.missingChat = "1"; });
  await page.locator(".progress .chat-action button").press("Enter");
  assert.equal(await page.locator(".progress .chat-action [role=alert]").innerText(), "チャットを特定できません。");
  await fits(page);
  assert.equal(chats().length, 5);
});

test("T06 重複候補の最新を表示し、関連付ける報告の版を送る", async t => {
  const { page, calls } = await sample(t, 1, "occupied");
  await page.getByRole("searchbox").fill("再生速度の設定");
  await page.locator(".candidate-report").getByText(/3件のうち最新/).waitFor();
  await page.setViewportSize({ width: 390, height: 844 });
  await fits(page);
  await page.getByRole("button", { name: "現在の作業に関連付ける" }).click();
  await page.getByText("記録しました。").waitFor();
  const decision = calls.find(c => c.op === "change_link")?.input;
  assert.ok(decision && "taskId" in decision && decision.taskId === "new");
  assert.match(JSON.stringify(decision), /"action":"attach"/);
});

test("T07 全体とプロジェクトのメモ、変換中の入力・監視停止・競合・未保存の保護、保存設定と復旧", { timeout: 30000 }, async t => {
  const { page, calls, service, emit, opened } = await sample(t, 1, "questions");
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await button("メモ").click();
  const draft = page.getByLabel("新しいメモ");
  await page.getByText("まだメモはありません").waitFor();
  await draft.fill("旅の準備");
  await draft.dispatchEvent("keydown", { key: "Enter", ctrlKey: true, isComposing: true });
  assert.equal(calls.filter(c => c.op === "change_memo").length, 0);
  await emit("monitor", "stopped");
  await page.locator("main").getByText("監視停止", { exact: true }).waitFor();
  assert.equal(await draft.inputValue(), "旅の準備");
  await emit("monitor", "ready");
  await page.locator(".row").first().waitFor();
  await draft.press("Control+Enter");
  await page.locator(".memo-item").waitFor();
  await button("ピン留め").click();
  await button("ピン留めを解除").waitFor();
  await draft.fill("**出発前に確認**\n- 乗り換え時間は15分以上\n- 予約の変更期限をカレンダーに追加");
  await button("追加").click();
  await page.locator(".memo-item").nth(1).waitFor();
  await draft.fill("宿のチェックイン時刻を旅程表にも表示する。");
  await fits(page);
  if (process.env.BOARD_W3_IMAGES === "1") await page.screenshot({ path: "docs/windows-w3.png" });
  await page.keyboard.press("Escape");
  await button("入力を続ける").click();
  assert.ok(calls.some(c => c.op === "set_unsaved" && "dirty" in c.input && c.input.dirty));
  await draft.clear();
  await page.locator(".memo-item").first().getByText("編集").click();
  const edit = page.getByLabel("メモを編集");
  await edit.fill("手元の編集");
  const { id, revision } = service.memos.list(null)[0]!;
  service.memos.change(null, { action: "edit", id, revision, body: "別の版" });
  await edit.press("Control+Enter");
  await page.locator(".memos [role=alert]").waitFor();
  await page.locator(".memo-edit pre").filter({ hasText: "別の版" }).waitFor();
  assert.equal(await edit.inputValue(), "手元の編集");
  assert.equal(service.memos.list(null)[0]!.body, "別の版");
  await page.keyboard.press("Escape");
  await button("破棄して閉じる").click();
  await button("履歴へ移す").click();
  await page.getByText("記録しました。").waitFor();
  assert.ok(calls.some(c => c.op === "archive_task" && "place" in c.input && "decision" in c.input));
  await button("このプロジェクトのメモ").click();
  await page.getByText("まだメモはありません").waitFor();
  await draft.fill("[案内](https://example.invalid/) [開けない](file:///test) <script>test</script>");
  await draft.press("Control+Enter");
  await page.getByRole("link", { name: "案内" }).click();
  assert.deepEqual(await opened, { href: "https://example.invalid/" });
  assert.equal(await page.locator(".memo-markdown a, .memo-markdown script").count(), 1);
  await button("その他の操作").click();
  await button("移動").click();
  await button("移動する").click();
  await page.getByText(/全体メモに移動/).waitFor();
  await button("メモを閉じる").click();
  await button("プロジェクト設定").click();
  await button("保存データ").click();
  await page.getByLabel("長期停滞の判定（日）").fill("12");
  await button("判定日数を保存").click();
  await page.getByText("長期停滞の判定日数を保存しました。").waitFor();
  await button("保持期間を保存").click();
  await page.getByText("保持期間を保存しました。").waitFor();
  await button("控えを作成").click();
  await button("別名で復旧").click();
  await page.getByText(/別名で復旧しました/).waitFor();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await fits(page);
  }
});

test("T08 裏で削除中も検索とメモを使え、完了時に入力や焦点を奪わない", async t => {
  const { page, cleanup, calls } = await sample(t, 1, "completed");
  await page.locator(".metrics").getByText("削除候補").click();
  const picks = page.locator(".candidate-row input");
  await picks.first().check();
  await picks.nth(1).check();
  const review = page.getByText("削除内容を確認");
  await review.click();
  await page.getByLabel(/Git で無視/).check();
  await page.getByLabel(/注意事項がある/).check();
  cleanup.phase = "checking";
  await page.getByText("2件を削除する").click();
  const notice = page.locator(".cleanup-notice");
  await notice.getByText(/削除前の再確認中/).waitFor();
  assert.equal(await page.locator("dialog[open]").count(), 0);
  await picks.first().check();
  assert.ok(await review.isDisabled());
  await picks.first().uncheck();
  const search = page.getByRole("searchbox");
  await search.fill("該当なし");
  assert.equal(await picks.count(), 0);
  await search.clear();
  cleanup.phase = "removing";
  await notice.getByText(/削除中/).waitFor();
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await fits(page);
    if (width === 390) {
      await page.getByText("一覧に戻る", { exact: true }).click();
      await page.locator("aside.inspector").waitFor({ state: "hidden" });
    }
    await notice.getByText(/削除中/).waitFor();
    if (process.env.BOARD_CLEANUP_IMAGES === "1" && width !== 320)
      await page.screenshot({ path: "docs/cleanup-progress-" + width + ".png" });
  }
  await page.setViewportSize({ width: 1440, height: 840 });
  await page.getByRole("button", { name: "メモ", exact: true }).click();
  const draft = page.getByLabel("新しいメモ");
  await draft.fill("次に確認すること");
  await draft.press("Control+Enter");
  await page.locator(".memo-item").waitFor();
  await draft.fill("書きかけ");
  cleanup.phase = "done";
  await notice.getByText("削除結果を見る").waitFor();
  assert.ok(await draft.evaluate(el => el.matches(":focus")));
  assert.equal(await draft.inputValue(), "書きかけ");
  assert.equal(calls.filter(c => c.op === "confirm_cleanup").length, 1);
  await draft.clear();
  await page.keyboard.press("Escape");
  await notice.getByText("削除結果を見る").click();
  await page.locator(".cleanup").getByText("ワークツリー 2件を削除").waitFor();
  await page.keyboard.press("Escape");
  await notice.getByLabel("削除通知を閉じる").click();
  await notice.waitFor({ state: "hidden" });
});

test("T08 削除候補の選択と解除、無視ファイルと枝の選択、Windows 確認での取り消し", async t => {
  const { page, calls } = await sample(t, 1, "completed");
  await page.locator(".metrics").getByText("削除候補").click();
  const picks = page.locator(".candidate-row input");
  await picks.first().check();
  await page.getByRole("searchbox").fill("該当なし");
  await page.getByRole("searchbox").clear();
  assert.ok(!await picks.first().isChecked());
  await picks.first().check();
  await page.getByText("削除内容を確認").click();
  const confirm = page.getByText("1件を削除する");
  await confirm.waitFor();
  assert.ok(await confirm.isDisabled());
  await page.getByLabel(/ローカルブランチ .* も削除/).check();
  await page.getByLabel(/Git で無視/).check();
  await page.getByText(/受信箱への保存失敗/).waitFor();
  assert.ok(await confirm.isDisabled());
  await page.getByLabel(/注意事項がある/).check();
  assert.ok(await confirm.isEnabled());
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    await fits(page);
    if (width === 390 && process.env.BOARD_W3_IMAGES === "1") await page.screenshot({ path: "docs/windows-w3-narrow.png" });
  }
  await confirm.click();
  await page.locator(".cleanup").waitFor({ state: "hidden" });
  const [request] = calls.filter(c => c.op === "confirm_cleanup");
  assert.match(JSON.stringify(request!.input), /"includeIgnored":true/);
  assert.match(JSON.stringify(request!.input), /"allowWarnings":true/);
  assert.ok(await picks.first().isChecked());
});

test("通常の一覧に手元と他の PC を一度ずつ表示し、PC・検索・分類・プロジェクトを組み合わせる", async t => {
  const { page, shared, calls } = await sample(t, 1, false, true);
  const rows = page.locator(".rows button.row");
  const pc = page.getByRole("combobox", { name: "PC", exact: true });
  const remote = rows.filter({ hasText: "旅程の印刷プレビュー" });
  await remote.waitFor();
  assert.equal(await pc.inputValue(), "");
  assert.deepEqual(await pc.locator("option").allTextContents(), ["すべての PC", "デスク（この PC）", "ノート", "作業室"]);
  assert.equal(await rows.count(), 106);
  assert.equal(await rows.filter({ hasText: "デスク（この PC）" }).count(), 104);
  assert.equal(await rows.filter({ hasText: "旅程の並べ替え" }).count(), 0);
  assert.match(await rows.last().innerText(), /通信途絶（前回値）/);
  await remote.click();
  const badge = remote.locator(".comparison .result.outside");
  const background = (element: HTMLElement | SVGElement) => getComputedStyle(element).backgroundColor;
  assert.equal(await badge.innerText(), "履歴外");
  const highlight = await badge.evaluate(background);
  assert.notEqual(highlight, "rgba(0, 0, 0, 0)");
  assert.equal(await rows.filter({ hasText: "デスク（この PC）" }).locator(".comparison .result.outside").first().evaluate(background), highlight);
  assert.notEqual(await rows.last().locator(".comparison .result.included").evaluate(background), highlight);
  await page.getByText("共有開始時", { exact: true }).waitFor();
  assert.match(await page.locator("aside").innerText(), /閲覧専用/);
  assert.equal(await page.locator("aside").getByRole("button", { name: /削除|訂正|メモ|履歴へ移す|チャット/ }).count(), 0);
  assert.equal(await remote.locator('[title*="チャット"]').count(), 0);
  await fits(page);
  if (process.env.BOARD_PC_IMAGES === "1") await page.screenshot({ path: "docs/windows-pcs.png" });
  const project = page.locator(".rail button").filter({ hasText: "旅の手帳 · ノート" });
  await project.click();
  assert.equal(await rows.count(), 1);
  await pc.selectOption({ label: "ノート" });
  assert.equal(await rows.count(), 1);
  assert.match(await rows.first().innerText(), /ノート/);
  await page.getByRole("searchbox").fill("旅程");
  await page.getByLabel("担当", { exact: true }).selectOption("codex");
  assert.equal(await rows.count(), 0);
  await page.getByLabel("担当", { exact: true }).selectOption("claude");
  await remote.waitFor();
  await page.getByLabel("作業段階").selectOption("awaiting_review");
  assert.equal(await rows.count(), 1);
  await page.getByRole("searchbox").fill("該当なし");
  await page.getByText("絞り込みを解除").click();
  assert.equal(await rows.count(), 106);
  await pc.selectOption({ label: "デスク（この PC）" });
  assert.equal(await rows.count(), 104);
  await page.locator("aside").getByText("比較先を変更", { exact: true }).waitFor();
  await pc.selectOption(shared.slots[2]!.pc);
  assert.equal(await rows.count(), 1);
  assert.match(await page.locator(".head").innerText(), /閲覧専用[\s\S]*最終受信/);
  assert.match(await page.locator(".metrics").innerText(), /要確認\s*0\s*稼働中\s*0/);
  await page.getByRole("button", { name: "再取得", exact: true }).click();
  assert.ok(!calls.some(c => c.op === "rescan" || c.op === "manage_sharing"));
  await page.reload();
  await remote.waitFor();
  assert.equal(await pc.inputValue(), "");
  assert.equal(await rows.count(), 106);
});

test("通常の一覧で狭幅のPC切り替え、同名端末、前回値、失効後の手元への復帰を確認する", async t => {
  const { page, shared, emit } = await sample(t, 1, false, true);
  const rows = page.locator(".rows button.row");
  const pc = page.getByRole("combobox", { name: "PC", exact: true });
  await rows.nth(105).waitFor();
  await page.getByRole("button", { name: "詳細を閉じる" }).click();
  for (const width of [1201, 1024, 851, 720, 390, 320]) {
    await page.setViewportSize({ width, height: 900 });
    await fits(page);
    if (width === 390 && process.env.BOARD_PC_IMAGES === "1") await page.screenshot({ path: "docs/windows-pcs-narrow.png" });
    await pc.selectOption({ label: "ノート" });
    assert.equal(await rows.count(), 1);
    await rows.locator(".comparison .result.outside").waitFor();
    await rows.first().click();
    await page.locator("aside h2").filter({ hasText: "旅程の印刷プレビュー" }).waitFor();
    await fits(page);
    await page.keyboard.press("Escape");
    await page.locator(".row:focus").waitFor();
    await pc.selectOption("");
  }
  const second = shared.slots[1]!;
  const third = shared.slots[2]!;
  third.name = second.name;
  await emit("places-changed", { generation: "a", sequence: 22, ids: ["shared"] });
  await pc.selectOption({ label: second.name + " · " + second.pc.slice(0, 8) });
  assert.equal(await rows.count(), 1);
  await rows.first().click();
  shared.state = "権限失効";
  shared.slots = [];
  await emit("places-changed", { generation: "a", sequence: 23, ids: ["shared"] });
  await page.getByText(/他の PC を表示できません/).waitFor();
  assert.equal(await pc.inputValue(), "");
  assert.equal(await rows.count(), 104);
  assert.doesNotMatch(await page.locator("body").innerText(), /ノート|印刷プレビュー|乗り換え案内/);
});

test("T12・T13 全 PC の選択、前回値、時系列、2台の履歴、狭幅と失効時の消去", async t => {
  const { page, shared, emit, calls } = await sample(t);
  await page.getByRole("searchbox").fill(keyword);
  await page.locator(".rail button").filter({ hasText: "共有一覧" }).click();
  await page.getByText("共有開始時", { exact: true }).waitFor();
  const rows = page.locator(".shared button.row");
  assert.equal(await rows.count(), 3);
  assert.equal(await page.getByLabel("状態の動き").count(), 0);
  assert.equal(await rows.locator(".working").evaluate(el => getComputedStyle(el, "::before").animationName), "sweep");
  assert.match(await page.locator(".metrics").innerText(), /稼働中\s*1/);
  assert.match(await rows.last().innerText(), /通信途絶（前回値）/);
  assert.equal(await page.getByRole("button", { name: /削除|再走査|訂正|メモ|履歴へ移す/ }).count(), 0);
  await fits(page);
  if (process.env.BOARD_W5_IMAGES === "1") await page.screenshot({ path: "docs/windows-w5.png" });
  await page.getByRole("searchbox").fill("旅程");
  assert.equal(await rows.count(), 2);
  await rows.last().click();
  await page.getByRole("button", { name: "Git ツリー" }).click();
  await page.locator(".commit-line").waitFor();
  await page.getByRole("button", { name: "Git 履歴" }).click();
  await page.locator(".reader-columns .commit-line").nth(1).waitFor();
  await page.locator(".reader-columns .commit-line").first().click();
  await page.getByText("もう一方の PC にも同じコミットがあります").waitFor();
  await fits(page);
  await page.getByRole("button", { name: "ワークツリー" }).click();
  await page.getByRole("button", { name: "詳細を閉じる" }).click();
  await page.getByRole("searchbox").fill("");
  for (const width of [1024, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await fits(page);
    if (width === 390 && process.env.BOARD_W5_IMAGES === "1") await page.screenshot({ path: "docs/windows-w5-narrow.png" });
    await rows.first().click();
    await page.locator(".return-list:focus").waitFor();
    await fits(page);
    await page.keyboard.press("Escape");
    await page.locator(".row:focus").waitFor();
  }
  await page.getByRole("button", { name: "通常表示", exact: true }).click();
  assert.equal(await page.getByRole("searchbox").inputValue(), keyword);
  await page.locator(".return-list").click();
  await page.locator(".compact-bar").getByText("共有一覧").click();
  await rows.first().click();
  shared.state = "権限失効";
  shared.slots = [];
  await emit("places-changed", { generation: "a", sequence: 22, ids: ["shared"] });
  await page.getByText("閲覧許可を確認してください").waitFor();
  assert.doesNotMatch(await page.locator("body").innerText(), /旅程|ノート|乗り換え/);
  assert.ok(calls.every(c => !["rescan", "edit_project", "recheck_place", "list_commits"].includes(c.op)));
});

test("T14 通知元と未読で絞り、発生時と現在を区別して該当する PC の行を開く", async t => {
  const { page, shared, emit, calls } = await sample(t);
  await page.locator(".rail button").filter({ hasText: "共有一覧" }).click();
  const show = async () => {
    await page.getByRole("button", { name: "通知", exact: true }).click();
    await page.locator(".reader-notices article").nth(1).waitFor();
  };
  await show();
  const entries = page.locator(".reader-notices article");
  assert.match(await entries.first().innerText(), /版 2.*検証 失敗/);
  assert.match(await entries.first().innerText(), /旅程の並べ替え.*検証 一部のみ/);
  await fits(page);
  if (process.env.BOARD_W6_IMAGES === "1") await page.screenshot({ path: "docs/windows-w6.png" });
  await page.getByRole("button", { name: "未読のみ" }).click();
  assert.equal(await entries.count(), 1);
  await page.getByLabel("通知元").selectOption(shared.slots[1]!.slot);
  await page.getByText("この通知元にお知らせはありません。").waitFor();
  await page.getByLabel("通知元").selectOption(shared.slots[0]!.slot);
  await entries.nth(1).waitFor();
  for (const width of [1440, 1024, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 960 : 840 });
    await fits(page);
    if (width === 390 && process.env.BOARD_W6_IMAGES === "1") await page.screenshot({ path: "docs/windows-w6-narrow.png" });
    await entries.first().getByRole("button", { name: "一覧で開く" }).click();
    await page.locator("aside h2").filter({ hasText: "旅程の並べ替え" }).waitFor();
    assert.match(await page.locator("aside .inspector-head").innerText(), /デスク/);
    if (width <= 1200) await page.locator(".return-list").click();
    await show();
  }
  shared.state = "権限失効";
  shared.slots = [];
  await emit("places-changed", { generation: "a", sequence: 30, ids: ["shared"] });
  await page.getByText("閲覧許可を確認してください").waitFor();
  assert.equal(await entries.count(), 0);
  assert.ok(calls.some(c => c.op === "read_notices"));
  assert.ok(calls.every(c => !["correct_report", "change_question", "change_link"].includes(c.op)));
});

test("設定内から背景へドラッグしても閉じず、背景のクリックでは閉じる", async t => {
  const { page } = await sample(t);
  await page.locator(".rail button").filter({ hasText: "共有設定" }).click();
  const dialog = page.getByRole("dialog", { name: "プロジェクト設定" });
  const input = dialog.getByLabel("PC の表示名");
  await input.fill("編集中の名前");
  await input.scrollIntoViewIfNeeded();
  const field = (await input.boundingBox())!;
  const box = (await dialog.boundingBox())!;
  const y = field.y + field.height / 2;
  await page.mouse.move(field.x + field.width / 2, y);
  await page.mouse.down();
  await page.mouse.move(box.x - 15, y, { steps: 10 });
  await page.mouse.up();
  assert.ok(await dialog.isVisible());
  assert.equal(await input.inputValue(), "編集中の名前");
  assert.ok(await input.evaluate((e: HTMLInputElement) => e.selectionStart !== e.selectionEnd));
  await page.mouse.click(box.x - 15, y);
  await dialog.waitFor({ state: "hidden" });
});

test("設定の全タブで外枠とタブ位置を保ち、長い本文だけをスクロールする", async t => {
  const { page } = await sample(t);
  await page.locator(".rail button").filter({ hasText: "共有設定" }).click();
  const dialog = page.getByRole("dialog", { name: "プロジェクト設定" });
  const tabs = dialog.getByRole("group", { name: "設定の種類" });
  const input = dialog.getByLabel("PC の表示名");
  await input.waitFor();
  for (const viewport of [{ width: 1440, height: 960 }, { width: 390, height: 844 }, { width: 320, height: 360 }]) {
    await page.setViewportSize(viewport);
    const box = (await dialog.boundingBox())!;
    const top = await tabs.boundingBox();
    assert.ok(box.y >= 0 && box.y + box.height <= viewport.height);
    await dialog.getByRole("button", { name: "共有設定を保存" }).scrollIntoViewIfNeeded();
    assert.deepEqual(await tabs.boundingBox(), top);
    for (const name of ["登録済み", "保存データ", "連携", "起動と診断", "共有設定"]) {
      await tabs.getByRole("button", { name, exact: true }).click();
      if (name === "共有設定") await input.waitFor();
      await fits(page);
      assert.deepEqual(await dialog.boundingBox(), box, name);
      assert.deepEqual(await tabs.boundingBox(), top, name);
    }
  }
  await page.keyboard.press("Escape");
  await dialog.waitFor({ state: "hidden" });
});


test("直接接続で共有先・対象・項目を明示し、送信だけを止められる", async t => {
  const { page, sharing, change } = await sample(t);
  const button = (name: string) => page.getByRole("button", { name, exact: true });
  await page.locator(".rail button").filter({ hasText: "共有設定" }).click();
  await button("共有をオンにする").waitFor();
  assert.ok(await button("共有をオンにする").isDisabled());
  assert.equal(await page.locator(".share-choice input:checked").count(), 0);
  await page.locator(".share-choice input[type=checkbox]").first().check();
  assert.ok(await button("共有をオンにする").isDisabled());
  await button("共有設定を保存").click();
  await page.getByRole("button", { name: "共有をオンにする", disabled: false }).waitFor();
  assert.equal(sharing.peers[0]!.choices.projects.length, 1);
  assert.ok(!sharing.peers[0]!.choices.text && !sharing.peers[0]!.choices.history);
  await button("共有をオンにする").click();
  await button("共有をオフにする").waitFor();
  assert.ok(sharing.enabled);
  await change("a", 2);
  await page.locator(".rail button").filter({ hasText: "共有中" }).waitFor({ state: "attached" });
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: width === 1440 ? 960 : 844 });
    await page.locator(".setting-panel:not([hidden])").evaluate(e => { e.scrollTop = 0; });
    await fits(page);
    await page.waitForFunction(() => [...document.querySelectorAll(".pc-sharing, .pc-sharing form")]
      .every(e => e.scrollWidth <= e.clientWidth + 1));
    if (width !== 320 && process.env.BOARD_SHARING_IMAGES === "1") {
      await page.screenshot({ path: "docs/windows-direct" + (width === 390 ? "-narrow" : "") + ".png" });
    }
  }
  await page.getByLabel(/^Git 履歴（件名/).check();
  await button("共有をオフにする").click();
  await button("共有をオンにする").waitFor();
  assert.ok(sharing.active && !sharing.enabled);
  assert.ok(!sharing.peers[0]!.choices.history);
  await button("共有設定を保存").click();
  await page.getByRole("button", { name: "共有をオンにする", disabled: false }).waitFor();
  assert.ok(sharing.peers[0]!.choices.history);
  await button("直接接続を停止").click();
  await button("直接接続をオンにする").waitFor();
  assert.ok(!sharing.active);
});

test("監視を止めたプロジェクトが残っていても設定を保存し直さずに相手を切り替えられる", async t => {
  const { page, sharing } = await sample(t);
  const peer = sharing.peers[0]!;
  peer.choices.projects.push({ project: "repo_10000000-0000-4000-8000-000000000003", name: "監視停止中の作業" });
  sharing.peers.push({ ...peer, pc: "10000000-0000-4000-8000-000000000004", name: "作業室",
    choices: { automatic: true, text: true, history: true, projects: [] } });
  await page.locator(".rail button").filter({ hasText: "共有設定" }).click();
  await page.locator(".peer-options button").filter({ hasText: "作業室" }).click();
  assert.ok(await page.getByLabel("「作業室」に全件を自動共有").isChecked());
  await page.locator(".peer-options button").filter({ hasText: "ノート" }).click();
  assert.ok(!await page.getByLabel("「ノート」に全件を自動共有").isChecked());
  assert.equal(peer.choices.projects.length, 1);
});

test("全件の自動共有は相手を選んで保存したときだけ報告詳細と Git 履歴を含める", async t => {
  const { page, sharing } = await sample(t);
  await page.locator(".rail button").filter({ hasText: "共有設定" }).click();
  const all = page.getByLabel("「ノート」に全件を自動共有");
  assert.equal(await all.isChecked(), false);
  await all.check();
  assert.equal(await page.locator(".share-choice input:checked").count(), 4);
  assert.ok(await page.getByLabel(/^Git 履歴（件名/).isDisabled());
  assert.ok(await page.getByLabel(/^報告の詳細（次/).isChecked());
  assert.ok(!sharing.peers[0]!.choices.automatic);
  for (const width of [1440, 390, 320]) {
    await page.setViewportSize({ width, height: 840 });
    await fits(page);
  }
  await page.getByRole("button", { name: "共有設定を保存" }).click();
  await page.getByText("変更を保存すると次の送信から反映します。").waitFor({ state: "hidden" });
  const saved = sharing.peers[0]!.choices;
  assert.ok(saved.automatic && saved.history && saved.text);
  assert.equal(saved.projects.length, 4);
});

test("証明書を交換し、ネットワーク・接続先・指紋の確認後に相手を登録・解除する", async t => {
  const { page, sharing } = await sample(t);
  sharing.ready = sharing.active = false;
  sharing.peers = [];
  const dialog = page.getByRole("dialog", { name: "プロジェクト設定" });
  const button = (name: string) => dialog.getByRole("button", { name, exact: true });
  await page.locator(".rail button").filter({ hasText: "共有設定" }).click();
  await dialog.getByLabel("PC の表示名").fill("作業室");
  await button("この PC の証明書を作成").click();
  await button("公開証明書を保存").click();
  await button("公開証明書を保存").click();
  await dialog.getByText("WorktreeBoard.peer を作成しました。").waitFor();
  await button("相手の証明書を読み込む").click();
  await dialog.getByLabel("使用する LAN・VPN").selectOption("192.168.1.10");
  const remote = dialog.getByLabel("相手の IPv4 アドレス");
  await remote.fill("192.168.1.20");
  assert.ok(await button("この PC を承認").isDisabled());
  await dialog.getByLabel(/相手の画面と指紋/).check();
  await remote.fill("203.0.113.40");
  assert.ok(await button("この PC を承認").isDisabled());
  await remote.fill("192.168.1.20");
  await dialog.getByLabel(/相手の画面と指紋/).check();
  for (const width of [390, 320, 1440]) {
    await page.setViewportSize({ width, height: 760 });
    await fits(page);
  }
  await button("この PC を承認").click();
  await button("共有設定を保存").waitFor();
  assert.equal(sharing.peers.length, 1);
  assert.ok(!sharing.active && !sharing.enabled);
  await button("直接接続をオンにする").click();
  await dialog.locator("summary").filter({ hasText: "接続先" }).click();
  await button("登録を解除…").click();
  await button("ノート の接続と登録を解除").click();
  await button("共有設定を保存").waitFor({ state: "hidden" });
  assert.equal(sharing.peers.length, 0);
});
