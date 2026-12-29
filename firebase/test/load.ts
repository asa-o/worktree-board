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
test("C14・C15 2台各104行を集約し、解除してローカルだけの状態に戻す", async t => {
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
    pc.body.registration.slots = [];
    pc.body.groups = {};
    for (const [i, project] of board.projects.entries()) {
      const slotId = randomUUID();
      pc.body.groups[slotId] = groups[i]!;
      pc.body.registration.slots.push({ slotId, fields: [] });
      db.prepare("INSERT INTO binding(slot,project,allow,status) VALUES(?,?,'[]','active')").run(slotId, project.id);
    }
    assert.equal((await call(token, "devices", pc.body)).status, 200);
    async function sync() {
      for (let i = 0; i < 16; ++i) {
        const item = prepare(db, source, board, Date.now());
        if (!item) return;
        const begin = Date.now();
        const res = await call(pc.secret, "sync", JSON.parse(item.body));
        assert.equal(res.status, 200);
        acknowledge(db, source, item, await res.json(), Date.now());
        http.push(Date.now() - begin);
        bytes += Buffer.byteLength(item.body);
      }
      assert.fail("送信が収束しません");
    }
    await sync();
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
  const changes = pcs.map(pc => pc.replay());
  await setTimeout(2000);
  await Promise.all(pcs.map(pc => pc.sync()));
  await page.waitForFunction(() => document.querySelectorAll(".work-row .live").length === 200);
  const front = changes.map(start => Date.now() - start);
  const db = database();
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
  for (const name of ["snapshots", "notices", "cleanup", "retryJobs"]) assert.ok((await db.collection(name).get()).empty);
  for (const name of ["devices", "subscriptions", "grants"]) {
    const all = await db.collection(name).get();
    assert.ok(!all.empty && all.docs.every(d => d.get("active") === false && !d.get("fid") && !d.get("digest")));
  }
  assert.equal((await (await call(token, "summary")).json()).devices.length, 0);
});
