import assert from "node:assert/strict";
import { test } from "node:test";
import { join } from "node:path";
import { mkdirSync, writeFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { gitLab } from "../../test/git-lab.ts";
import { openBoard } from "../../src/git/database.ts";
import { settings } from "../../src/board/settings.ts";
import { boardService } from "../../src/board/service.ts";
import { localShare } from "../../src/cloud/local.ts";
import { sender } from "../../src/cloud/sender.ts";
import { endpoint } from "../../src/cloud-contract/environment.ts";
import { database } from "../functions/src/core.ts";
import { cleanup } from "../functions/src/maintenance.ts";
import { api, checkHosts } from "./demo.ts";
import { call, login } from "./client.ts";

async function waitFor(title: string, check: () => Promise<boolean>, ms = 35000) {
  const until = Date.now() + ms;
  while (!await check()) {
    if (Date.now() >= until) assert.fail(title);
    await delay(350);
  }
}

test("C28〜C32 別々の一時 DB で送信を再開し、自動の先頭送信と15秒周期の依頼受付・解除を通す", async t => {
  checkHosts();
  const token = await login();
  const { groupId } = await (await call(token, "groups", { name: "自動同期の試験" })).json();
  const target = { projectId: "fictional-board", region: "asia-northeast1" };
  const base = endpoint(target, "ingest").replace(/v1\/$/, "");
  const real = globalThis.fetch;
  const db = database();
  // 本体には接続先の上書きを追加せず、架空の接続先宛てだけをローカルの関数に差し替える。
  t.mock.method(globalThis, "fetch", (url: string, init?: RequestInit) => {
    const to = String(url).replace(base, api + "ingest/");
    assert.equal(new URL(to).hostname, "127.0.0.1");
    return real(to, init);
  });
  async function setup(name: string) {
    let close = () => {};
    t.after(() => close());
    const lab = gitLab(t);
    const head = lab.commit(lab.linked, "日程.txt", name + "の日程");
    const file = join(lab.data, "board.sqlite");
    const local = openBoard(file);
    const config = settings();
    config.save(lab.configs({}));
    const service = boardService(local, config, lab.run);
    close = () => local.close();
    await service.rescan({});
    const dir = join(lab.data, "WorktreeBoard/firebase/production");
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "firebase-target.json"), JSON.stringify(target));
    const start = () => localShare(file, service.confirmed, (store, key) => sender(store, local, service, file, key), lab.data);
    let sharing = start();
    close = () => { sharing.close(); local.close(); };
    const registration = sharing.api({ kind: "prepare", project: service.confirmed().projects[0]!.id, allow: ["branch"],
      options: ["detail", "timeline", "worktreeGraph", "projectGraph", "subject"] }).pending!;
    const slotId = registration.slots[0]!.slotId;
    const deviceId = registration.deviceId;
    assert.equal((await call(token, "v2/devices", { registration, groups: { [slotId]: groupId }, name })).status, 200);
    sharing.api({ kind: "start", slot: slotId });
    sharing.close();
    sharing = start();
    assert.equal(sharing.api().bindings[0]?.slot, slotId);
    return { head, lab, slotId, deviceId, stop() {
      sharing.api({ kind: "stop", slot: slotId });
      sharing.close();
      sharing = start();
    }, retired: () => !sharing.api().bindings.length };
  }
  const a = await setup("南"), b = await setup("北");
  await Promise.all([a, b].map(async ({ slotId }) => {
    const pages = db.collection("graphPages").where("slotId", "==", slotId);
    await waitFor("先頭の自動送信", async () => (await pages.get()).size === 1);
    assert.equal((await db.collection("progressEvents").where("slotId", "==", slotId).get()).size, 2);
    const snapshot = (await (await call(token, "v2/snapshots?slots=" + slotId)).json())[0];
    assert.equal(snapshot.details.length, 2);
    const { placeId } = snapshot.rows.find((r: { main: boolean }) => !r.main);
    const result = await call(token, "v2/queries", { slotId, placeId, kind: "worktreeGraph" });
    const ticket = await result.json();
    assert.equal(ticket.status, "pending");
    await waitFor("行の履歴に対する応答", async () => (await pages.get()).size === 2);
    const read = (await (await call(token, "v2/queries/" + ticket.id)).json());
    assert.equal(read.status, "ready");
    assert.match(read.page.commits[0].subject, /の日程/);
    assert.equal(read.page.commits[0].oid, undefined);
  }));
  a.stop();
  await waitFor("解除を再起動後に処理", async () => a.retired());
  assert.equal(a.lab.git(a.lab.linked, "rev-parse", "HEAD"), a.head);
  assert.equal((await call(token, "v2/pages?kind=projectGraph&slotId=" + a.slotId)).status, 403);
  assert.equal((await call(token, "v2/pages?kind=projectGraph&slotId=" + b.slotId)).status, 200);
  b.stop();
  await waitFor("2台目の解除", async () => b.retired());
  for (const pc of [a, b]) assert.equal((await call(token, "revoke", { deviceId: pc.deviceId })).status, 200);
  for (let i = 0; i < 3; i++) await cleanup(db, Date.now(), Date.now() + 10000);
});
