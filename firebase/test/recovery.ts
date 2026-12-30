import assert from "node:assert/strict";
import test from "node:test";
import { httpHandler } from "../functions/src/http.ts";
import { database } from "../functions/src/core.ts";
import { cleanup } from "../functions/src/maintenance.ts";
import { example } from "./identity.ts";
import { call, fixture, login } from "./client.ts";
import { checkHosts, origin, uid } from "./demo.ts";

test("独自ドメインだけに API を許可し、旧サイトは有効な本人トークンでも拒否する", async t => {
  checkHosts();
  const token = await login();
  const previous = { BOARD_WEB_ORIGIN: process.env.BOARD_WEB_ORIGIN, BOARD_OWNER_UID: process.env.BOARD_OWNER_UID };
  t.after(() => {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  process.env.BOARD_OWNER_UID = uid;
  const site = "https://board.example.com";
  process.env.BOARD_WEB_ORIGIN = site;
  const owner = httpHandler(true);
  async function invoke(source: string | undefined, method: string, path: string, signed = true) {
    const headers: Record<string, string> = {};
    let status = 0;
    const req = { method, path, query: {}, body: {}, rawBody: Buffer.from("{}"), is: () => true, get: () => undefined,
      headers: { origin: source, authorization: signed ? "Bearer " + token : undefined } };
    const res = { set(k: string, v: string) { headers[k] = v; return this; },
      sendStatus(code: number) { status = code; }, json() { status = 200; } };
    await owner(req as unknown as Parameters<typeof owner>[0], res as unknown as Parameters<typeof owner>[1]);
    assert.equal(headers["Cache-Control"], "private, no-store");
    assert.equal(headers["Access-Control-Allow-Origin"], source === site ? site : undefined);
    return status;
  }
  assert.equal(await invoke(site, "GET", "/v1/access"), 200);
  assert.equal(await invoke(site, "GET", "/v1/access", false), 401);
  assert.equal(await invoke(site, "OPTIONS", "/v1/summary"), 204);
  for (const source of [undefined, "null", origin, "https://fictional-board.web.app",
    "https://fictional-board.firebaseapp.com", "https://board.example.com.invalid", site + ":444", "http://board.example.com"]) {
    assert.equal(await invoke(source, "GET", "/v1/summary"), 403);
    assert.equal(await invoke(source, "GET", "/v1/viewers"), 403);
    assert.equal(await invoke(source, "POST", "/v2/queries"), 403);
    assert.equal(await invoke(source, "OPTIONS", "/v1/summary"), 403);
  }
  // 旧環境変数が残った関数も標準ドメインを許可しない。
  process.env.BOARD_WEB_ORIGIN = "https://fictional-board.firebaseapp.com";
  assert.equal(await invoke(process.env.BOARD_WEB_ORIGIN, "GET", "/v1/access"), 403);
});

// 同じエミュレーターの DB と Auth を使い、試験プロセスの関数だけ設定を切り替える。
test("C32 旧版と追加許可を併用し、履歴・管理・v2 を独立に停止して復旧する", async t => {
  checkHosts();
  const token = await login();
  const { groupId } = await (await call(token, "groups", { name: "復旧確認" })).json();
  const a = fixture(groupId), b = fixture(groupId);
  const grant = { ...b.body.registration.slots[0], options: ["projectGraph"], rows: 1, omitted: 0 };
  assert.equal((await call(token, "devices", a.body)).status, 200);
  assert.equal((await call(token, "v2/devices", { ...b.body, registration: { ...b.body.registration, v: 2, slots: [grant] } })).status, 200);
  const keys = ["BOARD_WEB_ORIGIN", "BOARD_OWNER_UID", "BOARD_V2_ENABLED", "BOARD_HISTORY_ENABLED", "BOARD_MANAGEMENT_ENABLED"];
  const saved = keys.map(key => process.env[key]);
  t.after(() => keys.forEach((key, i) => {
    if (saved[i] === undefined) delete process.env[key];
    else process.env[key] = saved[i];
  }));
  process.env.BOARD_WEB_ORIGIN = origin;
  process.env.BOARD_OWNER_UID = uid;
  async function invoke(path: string, payload?: object, pc?: typeof a) {
    let status = 0;
    const handler = httpHandler(!pc);
    const req = { path, method: payload ? "POST" : "GET", body: payload, rawBody: Buffer.from(JSON.stringify(payload ?? {})),
      query: {}, headers: { authorization: "Bearer " + (pc?.secret ?? token), origin: pc ? undefined : origin },
      is: () => true, get: () => undefined };
    const res = { set() { return this; }, sendStatus(code: number) { status = code; }, json() { status = 200; } };
    await handler(req as unknown as Parameters<typeof handler>[0], res as unknown as Parameters<typeof handler>[1]);
    return status;
  }
  const old = { ...example, ...a.base, signals: [] };
  const current = { ...example, ...b.base, signals: [], v: 2, details: null };
  const poll = () => invoke("/v2/poll", { deviceId: b.deviceId }, b);
  process.env.BOARD_HISTORY_ENABLED = "false";
  assert.equal(await invoke("/v2/sync", current, b), 200);
  assert.equal(await poll(), 426);
  assert.equal(await invoke("/v2/queries", { slotId: b.slotId, kind: "projectGraph" }), 426);
  process.env.BOARD_HISTORY_ENABLED = "true";
  process.env.BOARD_MANAGEMENT_ENABLED = "false";
  assert.equal(await poll(), 200);
  assert.equal(await invoke("/v2/session", {}), 503);
  assert.equal(await invoke("/v1/viewers"), 503);
  assert.equal(await invoke("/v1/viewers", {}), 503);
  assert.equal(await invoke("/v1/revoke", { deviceId: a.deviceId }), 503);
  assert.equal(await invoke("/v2/summary"), 200);
  process.env.BOARD_MANAGEMENT_ENABLED = "true";
  process.env.BOARD_V2_ENABLED = "false";
  assert.equal(await invoke("/v1/sync", old, a), 200);
  assert.equal(await invoke("/v1/summary"), 200);
  assert.equal(await invoke("/v2/summary"), 426);
  assert.equal(await invoke("/v2/sync", current, b), 426);
  assert.equal(await invoke("/v1/sync", { ...a.base, seq: 2, kind: "retire" }, a), 200);
  process.env.BOARD_V2_ENABLED = "true";
  assert.equal(await invoke("/v2/sync", { ...current, seq: 2 }, b), 200);
  assert.equal(await invoke("/v1/sync", { ...old, seq: 3 }, a), 403);
  for (const pc of [a, b]) assert.equal((await call(token, "revoke", { deviceId: pc.deviceId })).status, 200);
  for (let i = 0; i < 3; i++) await cleanup(database(), Date.now(), Date.now() + 10000);
});
