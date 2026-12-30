import assert from "node:assert/strict";
import { test } from "node:test";
import { createHmac, randomUUID } from "node:crypto";
import { database } from "../functions/src/core.ts";
import { personalRef } from "../functions/src/viewers.ts";
import { subscriptions } from "../functions/src/subscriptions.ts";
import { call, code, fixture, login, rawCall } from "./client.ts";
import { chromium } from "playwright-core";
import { userInfo } from "node:os";
import { serve } from "../../src/board/server.ts";
import { uid, api, origin, checkHosts } from "./demo.ts";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { gitLab } from "../../test/git-lab.ts";
import { settings } from "../../src/board/settings.ts";
import { boardService } from "../../src/board/service.ts";
import { openBoard } from "../../src/git/database.ts";
import { localShare } from "../../src/cloud/local.ts";
import { sender } from "../../src/cloud/sender.ts";
import { endpoint } from "../../src/cloud-contract/environment.ts";
import { type Invitation } from "../../src/cloud-contract/connect.ts";

test("閲覧だけでは登録されず、PC の接続画面から本人を追加しても現在のログインを保持", async t => {
  checkHosts();
  await login();
  await login("travel-owner");
  const db = database();
  const home = userInfo().homedir;
  const browser = await chromium.launchPersistentContext(join(process.cwd(), "enrollment"), {
    channel: "chrome", headless: true, locale: "ja-JP", timeout: 15000,
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), APPDATA: join(home, "AppData/Roaming") },
  });
  const target = { projectId: "fictional-board", region: "asia-northeast1" };
  const base = endpoint(target, "ingest").replace(/v1\/$/, "");
  const real = globalThis.fetch;
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    const to = String(url).replace(base, api + "ingest/");
    assert.equal(new URL(to).hostname, "127.0.0.1");
    return real(to, init);
  });
  let stop = async () => {};
  t.after(async () => { await browser.close(); await stop(); await personalRef(db, uid).delete(); });
  const lab = gitLab(t);
  const file = join(lab.data, "board.sqlite");
  const source = openBoard(file);
  const config = settings();
  config.save(lab.configs({ name: "日程表", localOnly: true }));
  const service = boardService(source, config, lab.run);
  await service.rescan({});
  const dir = join(lab.data, "WorktreeBoard/firebase/production");
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, "firebase-target.json"), JSON.stringify(target));
  const sharing = localShare(file, service.confirmed, () => ({ close() {}, changed() {} }), lab.data);
  const server = await serve(service, 0, undefined, sharing.api, origin);
  stop = async () => {
    const id = sharing.api.live?.()?.deviceId;
    sharing.close(); await server.close(); source.close();
    if (id) await db.doc("devices/" + id).delete();
  };
  const page = await browser.newPage();
  page.setDefaultTimeout(18000);
  await page.goto(server.launch);
  const popup = page.waitForEvent("popup");
  await page.getByText("Google でログイン").click();
  const picker = await popup;
  await picker.bringToFront();
  await Promise.all([picker.waitForEvent("close"), picker.getByText(uid + "@example.invalid").first().click()]);
  await page.bringToFront();
  const frame = page.frameLocator(".computer-frame");
  await frame.getByRole("button", { name: "共有 オフ" }).click();
  await frame.getByText(/新規対象 0 件/).waitFor();
  assert.equal(sharing.api().automatic, undefined);
  page.once("dialog", d => d.accept());
  await frame.getByText("この PC で自動共有を使う").click();
  await frame.getByText("自動共有を設定済み").waitFor();
  assert.equal(sharing.api().automatic, true);
  const management = page.waitForEvent("popup");
  await frame.getByText("登録と通知の管理画面を開く").click();
  const manager = await management;
  manager.setDefaultTimeout(18000);
  await manager.bringToFront();
  const other = manager.waitForEvent("popup");
  manager.once("dialog", d => d.accept());
  await manager.getByText("自分の Google アカウントを追加").click();
  const choice = await other;
  await Promise.all([choice.waitForEvent("close"), choice.getByText("travel-owner@example.invalid").first().click()]);
  await manager.getByText(/travel-owner@example.invalid/).waitFor();
  await manager.getByText("全端末紛失時の復旧").waitFor();
  assert.equal((await rawCall(await login("travel-owner"), "subscriptions")).status, 200);
});

test("独立した一時 DB の2台が同じ GitHub を同時に登録し、再起動しても枠を増やさない", async t => {
  checkHosts();
  const root = await login(), db = database();
  const target = { projectId: "fictional-board", region: "asia-northeast1" };
  const base = endpoint(target, "ingest").replace(/v1\/$/, "");
  const real = globalThis.fetch;
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    const to = String(url).replace(base, api + "ingest/");
    assert.equal(new URL(to).hostname, "127.0.0.1");
    if (url.startsWith(base)) requests.push(String(init?.body));
    return real(to, init);
  });
  assert.equal((await rawCall(root, "personal/migrate", { remove: [] })).status, 200);
  t.after(async () => { await personalRef(db, uid).delete(); });
  async function machine(url: string) {
    let close = () => {};
    t.after(() => close());
    const lab = gitLab(t);
    lab.git(lab.main, "remote", "add", "origin", url);
    const file = join(lab.data, "board.sqlite");
    const source = openBoard(file);
    close = () => source.close();
    const config = settings();
    config.save(lab.configs({ name: "旅の手帳" }));
    const service = boardService(source, config, lab.run);
    await service.rescan({});
    const dir = join(lab.data, "WorktreeBoard/firebase/production");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "firebase-target.json"), JSON.stringify(target));
    const start = () => localShare(file, service.confirmed, (store, key) => sender(store, source, service, file, key), lab.data);
    let sharing = start();
    close = () => { sharing.close(); source.close(); };
    const value = await sharing.api.connect!({ kind: "invite" }) as Invitation;
    const device = db.doc("devices/" + value.deviceId);
    t.after(async () => { await device.delete(); });
    assert.equal((await rawCall(root, "personal/approve", value)).status, 200);
    await sharing.api.connect!({ kind: "complete", ticket: value.ticket });
    return { value, device, service, lab, api: sharing.api, info: () => sharing.api(),
      restart() { sharing.close(); sharing = start(); } };
  }
  const pcs = await Promise.all([machine("https://github.com/fictional-owner/trip.git"), machine("git@github.com:fictional-owner/trip.git")]);
  const until = async (done: () => boolean) => {
    for (let i = 0; i < 100; i++) { if (done()) return; await delay(300); }
    assert.fail("登録または送信が終わりません");
  };
  await until(() => pcs.every(pc => pc.info().bindings[0]?.last));
  const home = userInfo().homedir;
  const browser = await chromium.launchPersistentContext(join(process.cwd(), "personal"), {
    channel: "chrome", headless: true, locale: "ja-JP", timeout: 15000, timezoneId: "Asia/Tokyo",
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), APPDATA: join(home, "AppData/Roaming") },
  });
  const first = pcs[0]!;
  const server = await serve(first.service, 0, undefined, first.api, origin);
  try {
    const page = await browser.newPage();
    page.setDefaultTimeout(15000);
    await page.goto(server.launch);
    const popup = page.waitForEvent("popup");
    await page.getByText("Google でログイン").click();
    const picker = await popup;
    await picker.bringToFront();
    await Promise.all([picker.waitForEvent("close"), picker.getByText(uid + "@example.invalid").first().click()]);
    await page.bringToFront();
    const rows = page.locator(".viewer .rows .row");
    await rows.filter({ hasText: "この PC" }).first().waitFor();
    assert.equal(await rows.count(), 4);
    assert.equal(await rows.filter({ hasText: "この PC" }).count(), 2);
    assert.equal(await page.locator(".projects button").filter({ hasText: "旅の手帳" }).count(), 1);
    await page.getByLabel("すべての PC").selectOption(first.value.deviceId);
    assert.equal(await rows.count(), 2);
    await page.getByLabel("すべての PC").selectOption("");
    const output = join(import.meta.dirname, "../../.local/remote");
    mkdirSync(output, { recursive: true });
    for (const width of [1440, 390, 320]) {
      await page.setViewportSize({ width, height: 880 });
      if (width === 390) {
        const close = page.getByRole("button", { name: "一覧へ戻る" });
        if (await close.isVisible()) await close.click();
      }
      assert.ok(await page.evaluate(() => document.documentElement.scrollWidth <= innerWidth));
      if (width !== 320) await page.screenshot({ path: join(output, width === 1440 ? "personal.png" : "personal-narrow.png") });
    }
    await page.setViewportSize({ width: 1440, height: 900 });
    const management = page.waitForEvent("popup");
    await page.getByRole("link", { name: "共有管理" }).click();
    const manager = await management;
    manager.setDefaultTimeout(15000);
    await manager.getByText("本人アカウントと接続済み PC").waitFor();
    manager.once("dialog", dialog => dialog.accept("窓辺"));
    await manager.getByText("名前を変更").first().click();
    await manager.getByText("窓辺", { exact: true }).first().waitFor();
    await manager.close();
    assert.doesNotMatch(JSON.stringify(first.api.live!()), /repo_|wt_|fictional-owner|github\.com|digest|secret/);
  } finally { await browser.close(); await server.close(); }
  const groups = new Set<string>();
  for (const pc of pcs) {
    const slot = pc.info().bindings[0]!.slot;
    const saved = (await pc.device.get()).get("slots");
    groups.add(saved[slot].groupId);
    const snapshot = (await db.doc("snapshots/" + slot).get()).data()!;
    assert.equal(snapshot.rows.filter((r: { main: boolean }) => r.main).length, 1);
    pc.restart();
    assert.equal(pc.info().bindings[0]!.slot, slot);
    assert.equal(pc.info().automatic, true);
    pc.lab.git(pc.lab.main, "remote", "set-url", "origin", "https://github.com/fictional-fork/trip.git");
    await pc.service.rescan({});
  }
  await until(() => pcs.every(pc => pc.info().bindings[0]?.warning === "接続先が変わりました"));
  assert.equal(groups.size, 1);
  assert.doesNotMatch(requests.join(""), /fictional-owner|fictional-fork|github\.com|repo_|wt_|\.sqlite/);
});

test("旧手動登録と本人アカウント2件の新規登録を混ぜ、3件目の同時追加と失効後の再送を検証", async t => {
  const root = await login(), db = database();
  const groupId = (await (await call(root, "groups", { name: "既存グループ" })).json()).groupId;
  const desk = fixture(groupId), mobile = fixture(randomUUID());
  const device = (pc: typeof desk) => db.doc("devices/" + pc.deviceId);
  t.after(async () => {
    await personalRef(db, uid).delete();
    for (const pc of [desk, mobile]) await device(pc).delete();
  });
  assert.equal((await call(root, "devices", desk.body)).status, 200);
  const snapshot = { kind: "replace", quality: "complete", rows: [], signals: [] };
  const legacy = { ...desk.base, ...snapshot };
  assert.equal((await rawCall(desk.secret, "sync", legacy)).status, 200);
  const project = (pc: typeof desk, slotId: string, match: string | null, existing = false) =>
    rawCall(pc.secret, "v2/project", { deviceId: pc.deviceId, slotId, name: "旅の手帳", match, existing });
  assert.equal((await project(desk, randomUUID(), null)).status, 403);
  assert.equal((await rawCall(root, "personal/migrate", { remove: [] })).status, 200);
  const enroll = async (pc: typeof desk, user: string) => {
    const request = invite(pc);
    assert.equal((await rawCall(user, "personal/approve", request)).status, 200);
    const res = await rawCall(pc.secret, "v2/connect", request);
    assert.equal(res.status, 200);
    return (await res.json()).matchKey;
  };
  const key = await enroll(desk, root);
  const authorize = async (action: object) => {
    const ticket = (await (await rawCall(root, "personal/begin", action)).json()).ticket;
    assert.equal((await rawCall(desk.secret, "v2/prove", { ticket, deviceId: desk.deviceId })).status, 200);
    return ticket;
  };
  const ticket = await authorize({ kind: "add" });
  const token = await login("second-traveler");
  assert.equal((await rawCall(root, "personal/finish", { ticket, token })).status, 200);
  assert.equal(await enroll(mobile, token), key);
  const mac = (name: string) => createHmac("sha256", Buffer.from(key, "base64url")).update("github:v1:travel/" + name).digest("hex");
  assert.equal((await project(mobile, mobile.slotId, mac("one"))).status, 200);
  assert.equal((await project(desk, desk.slotId, mac("one"), true)).status, 200);
  const summary = await (await rawCall(token, "v2/summary")).json();
  assert.equal(summary.display[mobile.slotId], groupId);
  assert.deepEqual((await device(desk).get()).get("slots")[desk.slotId].fields, []);
  assert.equal((await project(desk, randomUUID(), mac("two"))).status, 200);
  const third = [desk, mobile].map(pc => ({ pc, slotId: randomUUID() }));
  const results = await Promise.all(third.map(({ pc, slotId }) => project(pc, slotId, mac("three"))));
  assert.deepEqual(results.map(r => r.status), [200, 200]);
  const groups = new Set<string>();
  for (const { pc, slotId } of third) {
    const slot = (await device(pc).get()).get("slots")[slotId];
    groups.add(slot.groupId);
    assert.equal((await project(pc, slotId, mac("three"))).status, 200);
    assert.equal((await project(pc, slotId, mac("four"))).status, 409);
  }
  assert.equal(groups.size, 1);
  const override = { kind: "link", deviceId: mobile.deviceId, slotId: mobile.slotId };
  for (const group of ["separate", "reset"]) {
    const ticket = await authorize({ ...override, group });
    assert.equal((await rawCall(root, "personal/finish", { ticket })).status, 200);
    const view = await (await rawCall(token, "v2/summary")).json();
    assert.equal(view.display[mobile.slotId] === groupId, group === "reset");
  }
  const sub = randomUUID();
  assert.equal((await rawCall(token, "subscriptions", { action: "enable", id: sub, name: "手帳", fid: "c" + "a".repeat(21) })).status, 200);
  assert.equal((await rawCall(root, "subscriptions", { action: "disable", id: sub })).status, 403);
  const remote = { ...mobile.base, ...snapshot, v: 2, details: null };
  assert.equal((await rawCall(mobile.secret, "v2/sync", remote)).status, 200);
  const member = (await (await rawCall(root, "personal")).json()).accounts[0];
  assert.deepEqual(member.notifications, ["手帳"]);
  const remove = await authorize({ kind: "remove", id: member.id });
  assert.equal((await rawCall(root, "personal/finish", { ticket: remove })).status, 200);
  assert.equal((await rawCall(token, "v2/summary")).status, 403);
  assert.equal((await project(mobile, mobile.slotId, mac("one"))).status, 401);
  assert.equal((await db.doc("subscriptions/" + sub).get()).get("active"), false);
  assert.equal((await device(desk).get()).get("active"), true);
  assert.equal((await device(desk).get()).get("uid"), undefined);
  // 解除直前に権限を照合済みの通知先追加も、書き込みの時点で再検査する。
  const late = { action: "enable", id: randomUUID(), name: "予備", fid: "c" + "b".repeat(21) };
  await assert.rejects(subscriptions(db, "POST", late, Date.now(), false, "second-traveler", uid), { status: 403 });
  assert.equal((await db.doc("subscriptions/" + late.id).get()).exists, false);
  // 旧版の通信に戻しても手動枠の状態は残り、失効した資格による更新や再登録はできない。
  assert.equal((await rawCall(token, "summary")).status, 403);
  assert.equal((await rawCall(mobile.secret, "sync", { ...mobile.base, ...snapshot, seq: 2 })).status, 401);
  assert.equal((await rawCall(root, "devices", mobile.body)).status, 403);
  assert.equal((await db.doc("snapshots/" + mobile.slotId).get()).get("version"), 1);
  const [old] = await (await rawCall(root, "snapshots?slots=" + desk.slotId)).json();
  assert.equal(old.version, 1);
  assert.equal(old.groupId, groupId);
  assert.equal((await rawCall(desk.secret, "sync", { ...legacy, seq: 2 })).status, 200);
});

function invite(pc: ReturnType<typeof fixture>): Invitation {
  return { ticket: randomUUID(), deviceId: pc.deviceId, digest: pc.digest, expires: Date.now() + 240000, scope: "standard-v1" };
}

test("起動した PC だけで承認を確定し、期限・取り違え・失効・再送を区別", async t => {
  const db = database();
  const root = await login();
  const pc = fixture(randomUUID()), other = fixture(randomUUID());
  const request = invite(pc);
  const device = db.doc("devices/" + pc.deviceId);
  assert.equal((await rawCall(root, "personal/migrate", { remove: [] })).status, 200);
  t.after(async () => { await personalRef(db, uid).delete(); await device.delete(); });
  const accept = (input: object) => rawCall(root, "personal/approve", input);
  const complete = (input: object) => rawCall(pc.secret, "v2/connect", input);
  assert.equal((await complete(request)).status, 403);
  assert.equal((await accept({ ...request, expires: 1 })).status, 410);
  assert.equal((await accept({ ...request, scope: "all" })).status, 400);
  assert.equal((await rawCall(await login("denied"), "personal/approve", request)).status, 403);
  assert.equal((await accept(request)).status, 200);
  assert.equal((await device.get()).exists, false);
  assert.equal((await rawCall(other.secret, "v2/connect", request)).status, 401);
  assert.equal((await complete({ ...request, deviceId: other.deviceId })).status, 403);
  const result = await complete(request);
  assert.equal(result.status, 200);
  assert.deepEqual(await result.json(), await (await complete(request)).json());
  assert.equal((await device.get()).get("uid"), uid);
  assert.equal((await accept(request)).status, 409);
  const project = { deviceId: pc.deviceId, slotId: randomUUID(), name: "試験用", existing: false, match: null };
  assert.equal((await rawCall(pc.secret, "v2/project", { ...project, fields: ["next"] })).status, 400);
  const initial = await (await rawCall(pc.secret, "v2/project", project)).json();
  assert.deepEqual(initial.slot.fields, ["title", "branch", "target"]);
  assert.deepEqual(await (await rawCall(pc.secret, "v2/project", project)).json(), initial);
  const ticket = (await (await rawCall(root, "personal/begin", { kind: "extend", field: "text" })).json()).ticket;
  assert.equal((await rawCall(pc.secret, "v2/prove", { ticket, deviceId: pc.deviceId })).status, 200);
  assert.equal((await rawCall(root, "personal/finish", { ticket })).status, 200);
  const scope = await (await rawCall(pc.secret, "v2/scope", { deviceId: pc.deviceId })).json();
  assert.deepEqual(scope, { extra: ["text"], slots: [project.slotId] });
  assert.ok((await device.get()).get("slots")[project.slotId].fields.includes("next"));
  await device.update({ active: false });
  assert.equal((await complete(request)).status, 403);
  assert.equal((await accept(invite(pc))).status, 409);
});

test("個人用への移行は旧許可を確認し、別ログインと登録 PC の一回の承認を照合する", async t => {
  const db = database();
  const root = await login();
  const session = async () => (await (await rawCall(root, "v2/session", { code: await code() })).json()).token;
  const old = await session();
  const [viewer] = await (await rawCall(root, "viewers", { action: "add", email: "previous@example.invalid" }, old)).json();
  const previous = await login("previous");
  assert.equal((await rawCall(previous, "summary")).status, 200);
  const migrate = "personal/migrate";
  assert.equal((await rawCall(previous, migrate, { remove: [viewer.id] })).status, 403);
  assert.equal((await rawCall(root, migrate, { remove: [] })).status, 409);
  assert.equal((await rawCall(root, migrate, { remove: [viewer.id] })).status, 200);
  t.after(async () => { await personalRef(db, uid).delete(); });
  assert.equal((await rawCall(root, "viewers", undefined, old)).status, 403);
  assert.equal((await rawCall(previous, "summary")).status, 403);
  assert.equal((await rawCall(root, "subscriptions")).status, 200);
  const pc = fixture(randomUUID());
  const device = db.doc("devices/" + pc.deviceId);
  t.after(async () => { await device.delete(); });
  await device.set({ deviceId: pc.deviceId, active: true, name: "書斎", digest: pc.digest, slots: {}, seq: 0, lastSeen: null });
  const start = async (kind: string, body = {}) => (await (await rawCall(root, "personal/begin", { kind, ...body })).json()).ticket;
  const ticket = await start("add");
  const token = await login("second");
  const proof = () => rawCall(pc.secret, "v2/prove", { deviceId: pc.deviceId, ticket });
  const end = (data: object, session?: string) => rawCall(root, "personal/finish", data, session);
  assert.equal((await end({ ticket, token })).status, 403);
  assert.equal((await proof()).status, 403);
  await device.update({ personalOwner: uid });
  assert.equal((await proof()).status, 200);
  assert.equal((await proof()).status, 403);
  assert.equal((await end({ ticket, token: root })).status, 403);
  assert.equal((await end({ ticket, token })).status, 200);
  assert.equal((await end({ ticket, token })).status, 403);
  assert.equal((await rawCall(token, "subscriptions")).status, 200);
  assert.equal((await rawCall(token, "groups", { name: "不許可" })).status, 403);
  const [member] = (await (await rawCall(token, "personal")).json()).accounts;
  await device.update({ uid: "second" });
  const recovery = await session();
  assert.equal((await end({ ticket: await start("add"), token }, recovery)).status, 403);
  const remove = { ticket: await start("remove", { id: member.id }) };
  assert.equal((await end(remove, old)).status, 428);
  assert.equal((await end(remove, recovery)).status, 200);
  assert.equal((await rawCall(token, "summary")).status, 403);
  assert.equal((await device.get()).get("active"), false);
});
