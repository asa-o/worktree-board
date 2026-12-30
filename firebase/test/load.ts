import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { userInfo } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { setTimeout } from "node:timers/promises";
import { chromium } from "playwright-core";
import { samples } from "../../test/board-fixture.ts";
import { applyEvents, attachSessions } from "../../src/activity/store.ts";
import type { ActivityEvent } from "../../src/contracts.ts";
import { createLab } from "../../src/probe/lab.ts";
import { openBoard } from "../../src/git/database.ts";
import { openState } from "../../src/cloud/state.ts";
import { acknowledge, prepare } from "../../src/cloud/queue.ts";
import { maintenance } from "../functions/src/index.ts";
import { database } from "../functions/src/core.ts";
import { call, fixture, login } from "./client.ts";
import { checkHosts, origin, uid } from "./demo.ts";

const percentile = (v: number[]) => v.toSorted((a, b) => a - b)[Math.ceil(v.length * .95) - 1]!;
async function inspectHistory(page: import("playwright-core").Page, pcs: { pc: ReturnType<typeof fixture> }[]) {
  const cold: number[] = [], warm: number[] = [], service: number[] = [];
  let polls = 0, sent = 0, failures = 0, bytes = 0;
  let active = true;
  const cancel = new AbortController();
  // 先頭の先送りを意図的に省き、未取得時の依頼と取得済みの読み込みを別に測る。
  async function worker({ pc }: typeof pcs[number]) {
    const { secret, deviceId } = pc;
    while (active) {
      await setTimeout(15000, undefined, { signal: cancel.signal }).catch(() => {});
      if (!active) return;
      const start = Date.now();
      const res = await call(secret, "v2/poll", { deviceId });
      polls++;
      assert.equal(res.status, 200);
      const { job } = await res.json();
      if (!job) continue;
      const ids = Array.from({ length: 100 }, () => randomUUID());
      const commits = ids.map((id, i) => ({ id, parents: ids.slice(i + 1, i + 2),
        subject: "共有した変更 " + (i + 1), committedAt: new Date(start - 1000 * i).toISOString() }));
      const body = { deviceId, job, page: { commits, more: false, omitted: 0, shallow: false } };
      bytes += Buffer.byteLength(JSON.stringify(body));
      const response = await call(secret, "v2/pages", body);
      assert.equal(response.status, 200);
      service.push(Date.now() - start);
      sent++;
    }
  }
  const workers = pcs.map(pc => worker(pc).catch(() => { failures++; }));
  try {
    const project = page.getByLabel("履歴のプロジェクト");
    const groups = await project.locator("option").evaluateAll(options => options.map(o => (o as HTMLOptionElement).value));
    assert.equal(groups.length, 4);
    for (let i = 0; i < 12; i++) {
      const group: string = groups[i % groups.length]!;
      const start = Date.now();
      if (i === 0) {
        await page.getByRole("button", { name: "Git 履歴", exact: true }).click();
        assert.equal(await project.inputValue(), group, "全プロジェクトからは先頭のプロジェクトの履歴を開く");
      } else await project.selectOption(group);
      await Promise.all(pcs.map(async ({ pc }) => {
        const slot = Object.keys(pc.body.groups).find(id => pc.body.groups[id] === group)!;
        await page.locator('.comparisons .commit-line[id^="' + slot + '-"]').first().waitFor({ timeout: 45000 });
        (i < groups.length ? cold : warm).push(Date.now() - start);
      }));
    }
    assert.equal(await page.locator(".comparisons .commit-line").count(), 200);
  } finally {
    active = false;
    cancel.abort();
    await Promise.all(workers);
    console.log("C31", JSON.stringify({ cold, warm, coldP95: percentile(cold), warmP95: percentile(warm),
      polls, sent, failures, bytes, serviceP95: percentile(service) }));
  }
  assert.equal(failures, 0);
  assert.equal(sent, 8);
  assert.ok(cold.length === 8 && warm.length === 16 && percentile(cold) <= 30000 && percentile(warm) <= 3000);
}

test("C14・C15・C31 2台各104行を集約し、解除してローカルだけの状態に戻す", async t => {
  checkHosts();
  const token = await login();
  const groups: string[] = [];
  for (let i = 1; i <= 4; ++i) {
    const res = await call(token, "groups", { name: "共通 " + i });
    groups.push((await res.json()).groupId);
  }
  const id = randomUUID();
  assert.equal((await call(token, "subscriptions", { id, action: "enable", fid: "c" + "a".repeat(21), name: "架空端末" })).status, 200);
  const http: number[] = [];
  let bytes = 0;
  async function sender(n: number) {
    const lab = createLab();
    const source = openBoard(join(lab.data, "sample.sqlite"));
    const board = samples(t, false, source).confirmed();
    const pc = fixture(groups[0]!);
    const db = openState(lab.data, pc.deviceId, true);
    t.after(() => { db.close(); source.close(); lab.close(); });
    pc.body.name = "机 " + n;
    const slots = [];
    pc.body.groups = {};
    for (const [i, project] of board.projects.entries()) {
      const slotId = randomUUID();
      pc.body.groups[slotId] = groups[i]!;
      const slot = { slotId, fields: [], options: ["projectGraph", "subject"], rows: 26, omitted: 0 };
      slots.push(slot);
      db.prepare("INSERT INTO binding(slot,project,allow,status) VALUES(?,?,'[]','active')").run(slotId, project.id);
      db.prepare("INSERT INTO view_grant VALUES(?,?)").run(slotId, JSON.stringify(slot));
    }
    const deviceId = pc.deviceId;
    assert.equal((await call(token, "v2/devices", { ...pc.body, registration: { ...pc.body.registration, v: 2, slots } })).status, 200);
    for (const slot of slots) assert.equal((await call(pc.secret, "v2/pair", { deviceId, slot })).status, 200);
    async function sync() {
      for (let i = 0; i < 16; ++i) {
        const item = prepare(db, source, board, Date.now());
        if (!item) return;
        const begin = Date.now();
        const value = JSON.parse(item.body);
        const res = await call(pc.secret, value.v === 2 ? "v2/sync" : "sync", value);
        assert.equal(res.status, 200);
        acknowledge(db, source, item, await res.json(), Date.now());
        http.push(Date.now() - begin);
        bytes += Buffer.byteLength(item.body);
      }
      assert.fail("送信が収束しません");
    }
    await sync();
    for (const { slotId } of slots) {
      assert.equal((await call(pc.secret, "v2/roots", { deviceId, slotId, project: randomUUID(), places: {} })).status, 200);
    }
    function replay() {
      const events: ActivityEvent[] = [];
      const at = Date.now();
      for (const source of ["claude", "codex"] as const) for (let i = 0; i < 100; ++i) {
        const worktreeId = board.rows[i]!.snapshot.worktreeId!;
        events.push({ worktreeId, source, schemaVersion: 1, eventId: `evt_${source}_${i}`,
          sessionKey: `session_${source}_${i}`, turnRef: `turn_${source}_${i}`, kind: "tool.used", observedAt: new Date(at).toISOString() });
      }
      for (const p of board.projects) {
        const worktreeId = board.rows.find(r => r.projectId === p.id)!.snapshot.worktreeId!;
        events.push({ worktreeId, source: "claude", schemaVersion: 1, eventId: `evt_${randomUUID()}`,
          sessionKey: `session_${randomUUID()}`, turnRef: `turn_${randomUUID()}`, kind: "turn.failed", observedAt: new Date(at).toISOString() });
      }
      applyEvents(source, events);
      attachSessions(source, board.rows, Date.now());
      return Date.now();
    }
    return { pc, replay, sync, source };
  }
  const pcs = [await sender(1), await sender(2)];
  const home = userInfo().homedir;
  const browser = await chromium.launchPersistentContext(join(process.cwd(), "probe"), {
    headless: true, channel: "chrome", locale: "ja-JP", timeout: 15000,
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), APPDATA: join(home, "AppData/Roaming") },
  });
  t.after(() => browser.close());
  const page = await browser.newPage();
  page.setDefaultTimeout(60000);
  await page.goto(origin);
  const popup = page.waitForEvent("popup");
  await page.getByText("Google でログイン").click();
  const picker = await popup;
  await Promise.all([picker.waitForEvent("close", { timeout: 15000 }),
    picker.getByText("demo-owner-only@example.invalid").first().click()]);
  await page.bringToFront();
  await page.locator(".work-row").nth(207).waitFor({ state: "attached" });
  // 両方を表示したまま測定し、非表示の DOM 更新を画面への反映と数えない。
  const history = await browser.newPage();
  history.setDefaultTimeout(60000);
  await history.goto(origin);
  await history.locator(".work-row").nth(207).waitFor();
  const requests = { reads: 0, queries: 0, cancelled: 0, failed: 0, responseBytes: 0 };
  const durations: number[] = [];
  const sizes: Promise<void>[] = [];
  browser.on("requestfailed", r => {
    if (!r.url().includes("/owner/") || r.method() === "OPTIONS") return;
    if (r.failure()?.errorText === "net::ERR_ABORTED" && r.method() === "GET" && /\/v2\/(pages|queries)/.test(r.url())) {
      requests.cancelled++;
    } else requests.failed++;
  });
  browser.on("requestfinished", r => {
    if (!r.url().includes("/owner/") || r.method() === "OPTIONS") return;
    if (r.method() === "GET") requests.reads++;
    else if (r.url().endsWith("/v2/queries")) requests.queries++;
    else requests.failed++;
    durations.push(Math.round(r.timing().responseEnd));
    sizes.push((async () => {
      const response = await r.response();
      if (!response?.ok()) requests.failed++;
      requests.responseBytes += (await r.sizes()).responseBodySize;
    })());
  });
  const changes = pcs.map(pc => pc.replay());
  const [front] = await Promise.all([(async () => {
    await setTimeout(2000);
    await Promise.all(pcs.map(pc => pc.sync()));
    await page.waitForFunction(() => !document.hidden && document.querySelectorAll(".work-row:has(.live)").length === 200 &&
      !!document.querySelector(".work-row .live")?.getClientRects().length);
    return changes.map(start => Date.now() - start);
  })(), inspectHistory(history, pcs)]);
  await Promise.all(sizes);
  console.log("C31 閲覧 API", JSON.stringify({ ...requests, p95: percentile(durations) }));
  assert.equal(requests.failed, 0);
  assert.equal(requests.queries, 8);
  const db = database();
  const collections = ["snapshots", "notices", "cleanup", "retryJobs", "graphQueues", "graphRoots", "graphPages",
    "graphRequests", "graphCursors", "viewGrants", "viewDetails", "progressEvents"];
  const counts = await Promise.all(collections.map(async name => [name, (await db.collection(name).get()).size]));
  console.log("C31 保存件数", JSON.stringify(Object.fromEntries(counts)));
  const notices = await db.collection("notices").get();
  assert.equal(notices.size, 8);
  const latency = notices.docs.map(doc => {
    const status = doc.get("delivery")[id];
    assert.equal(status.status, "accepted");
    return Date.parse(status.finishedAt) - Date.parse(doc.get("signal").occurredAt);
  });
  console.log("C14", JSON.stringify({ http: http.length, bytes, httpP95: percentile(http), front, fakeP95: percentile(latency) }));
  assert.ok(percentile(front) <= 45000 && percentile(latency) <= 30000);
  assert.equal((await call(token, "subscriptions", { action: "disable", id })).status, 200);
  assert.equal((await (await call(token, "subscriptions")).json()).items.length, 0);
  for (const pc of pcs) {
    assert.equal((await call(token, "revoke", { deviceId: pc.pc.deviceId })).status, 200);
    assert.equal(pc.source.prepare("SELECT count(*) AS n FROM events").get()!.n, 204);
    assert.equal(pc.source.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
  }
  // Scheduler からの起動は伴わない。実際の関数ハンドラーで削除と空の再確認を行う。
  process.env.BOARD_OWNER_UID = uid;
  for (let i = 0; i < 2; i++) await maintenance.run({ scheduleTime: new Date().toISOString() });
  for (const name of collections) assert.ok((await db.collection(name).get()).empty, name);
  for (const name of ["devices", "subscriptions", "grants"]) {
    const all = await db.collection(name).get();
    assert.ok(!all.empty && all.docs.every(d => d.get("active") === false && !d.get("fid") && !d.get("digest")));
  }
  assert.equal((await (await call(token, "summary")).json()).devices.length, 0);
});
