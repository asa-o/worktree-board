import assert from "node:assert/strict";
import { test } from "node:test";
import { database } from "../functions/src/core.ts";
import { personalRef } from "../functions/src/viewers.ts";
import { login } from "./client.ts";
import { chromium } from "playwright-core";
import { userInfo } from "node:os";
import { serve } from "../../src/board/server.ts";
import { permissionStore } from "../../src/board/permissions.ts";
import { uid, api, origin, checkHosts } from "./demo.ts";
import { join } from "node:path";
import { gitLab } from "../../test/git-lab.ts";
import { settings } from "../../src/board/settings.ts";
import { boardService } from "../../src/board/service.ts";
import { openBoard } from "../../src/git/database.ts";
import { localShare } from "../../src/cloud/local.ts";
import { endpoint } from "../../src/cloud-contract/environment.ts";
import { applyTarget } from "../../src/board/startup.ts";

test("T12・T13 常駐版で初回の監視先を選び、共有の承認後に登録応答を失っても同じ要求で再開", async t => {
  checkHosts();
  await login();
  const db = database();
  const home = userInfo().homedir;
  const browser = await chromium.launchPersistentContext(join(process.cwd(), "first-pc"), {
    channel: "chrome", headless: true, locale: "ja-JP", timeout: 15000,
    env: { ...process.env, USERPROFILE: home, LOCALAPPDATA: join(home, "AppData/Local"), APPDATA: join(home, "AppData/Roaming") },
  });
  const target = { projectId: "fictional-board", region: "asia-northeast1" };
  const base = endpoint(target, "ingest").replace(/v1\/$/, "");
  const real = globalThis.fetch;
  const tickets: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init?: RequestInit) => {
    const to = String(url).replace(base, api + "ingest/");
    assert.equal(to, api + "ingest/v2/connect");
    tickets.push(JSON.parse(String(init?.body)).ticket);
    const result = await real(to, init);
    if (tickets.length === 1 && result.ok) {
      await result.body?.cancel();
      throw new Error("試験用の応答喪失");
    }
    return result;
  });
  let stop = async () => {};
  t.after(async () => { await browser.close(); await stop(); await personalRef(db, uid).delete(); });
  const lab = gitLab(t);
  const file = join(lab.data, "board.sqlite");
  const source = openBoard(file);
  const service = boardService(source, settings(file + ".json"), lab.run);
  await service.rescan({});
  applyTarget({ ...target, boardDomain: "board.example.com" }, lab.data);
  let workers = 0;
  const sharing = localShare(file, service.confirmed, () => {
    workers++;
    return { close() {}, changed() {} };
  }, lab.data);
  const server = await serve(service, 0, undefined, sharing.api, origin, undefined, {
    store: permissionStore(file, origin, lab.data), list() {},
    prompt(id) { server.access!.decide(id, true); },
  });
  stop = async () => {
    const id = sharing.api.live?.()?.deviceId;
    sharing.close(); await server.close(); source.close();
    if (id) await db.doc("devices/" + id).delete();
  };
  server.access!.enable();
  const page = await browser.newPage();
  page.setDefaultTimeout(18000);
  await page.goto(origin + "/#setup=" + new URL(server.origin).port);
  const popup = page.waitForEvent("popup");
  await page.getByText("Google でログイン").click();
  const picker = await popup;
  await picker.bringToFront();
  await Promise.all([picker.waitForEvent("close"), picker.getByText(uid + "@example.invalid").first().click()]);
  await page.bringToFront();
  await page.getByRole("button", { name: "起動済みの PC を接続" }).click();
  const frame = page.frameLocator(".computer-frame");
  await frame.getByRole("button", { name: "プロジェクトを登録", exact: true }).click();
  assert.equal(workers, 0);
  assert.equal(service.confirmed().projects.length, 0);
  await frame.getByLabel("信頼するローカルリポジトリの絶対パス").fill(lab.main);
  await frame.getByLabel("表示名（任意）").fill("日程表");
  await frame.getByRole("button", { name: "登録して走査" }).click();
  await frame.getByText(/新規対象 1 件.*日程表/).waitFor();
  assert.equal(workers, 0);
  assert.equal(tickets.length, 0);
  assert.equal(service.confirmed().projects.length, 1);
  assert.equal(await frame.getByText("Windows ログオン時にボードを起動").count(), 0);
  page.once("dialog", d => d.accept());
  await frame.getByText("この PC で自動共有を使う").click();
  await frame.getByText(/登録結果を確認しています/).waitFor();
  await frame.getByText("自動共有を設定済み").waitFor({ timeout: 40000 });
  assert.equal(workers, 1);
  assert.equal(tickets.length, 2);
  assert.ok(tickets[0] && tickets[0] === tickets[1]);
  assert.equal(sharing.api().automatic, true);
});
