import assert from "node:assert/strict";
import { test } from "node:test";
import { generateKeyPairSync, randomBytes, sign, verify } from "node:crypto";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { browserAccess, type Tray } from "../src/board/browser-access.ts";
import { permissionStore, serializeKey, type PermissionStore } from "../src/board/permissions.ts";
import { serve } from "../src/board/server.ts";
import { challenge, loopback, transcript, type Challenge, type Hello } from "../src/cloud-contract/browser.ts";
import { createLab } from "../src/probe/lab.ts";
import { samples } from "./board-fixture.ts";

const site = "https://board.example.com", local = loopback(47831);
const key = () => generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
const random = () => randomBytes(32).toString("base64url");
function fixture() {
  const browser = key();
  const store: PermissionStore = { key: key(), permits: [], port: 0, save(port, permits) {
    this.port = port; this.permits = permits;
  } };
  function hello(purpose: Hello["purpose"] = "pair", permit: string | null = null): Hello {
    return { version: 1, purpose, client: serializeKey(browser), permit, nonce: random() };
  }
  function answer(value: Challenge, origin = local, hosting = site) {
    const proof = sign("sha256", transcript(value, hosting, origin, "browser"), { key: browser, dsaEncoding: "ieee-p1363" });
    return { version: 1, request: value.request, proof: proof.toString("base64url") };
  }
  const tray: Tray = { store, list() {}, prompt() { throw new Error("未承認"); } };
  return { tray, hello, answer };
}

test("T22 起動検査の間は内部の確認だけを許可し、確定するまで画面と接続を開かない", async t => {
  const { tray } = fixture();
  const server = await serve(samples(t), 0, undefined, undefined, site, undefined, tray, true);
  t.after(() => server.close());
  const { token, origin } = server;
  const post = (path: string, secret = "") => fetch(origin + path, { method: "POST",
    headers: { origin, "sec-fetch-site": "same-origin", authorization: "Bearer " + secret } });
  assert.equal((await fetch(origin + "/pc")).status, 503);
  assert.equal((await post("/pc/info")).status, 503);
  assert.equal((await post("/pc/start", token)).status, 503);
  assert.equal((await post("/api/update", token)).status, 503);
  assert.equal((await (await post("/pc/info", token)).json()).hosting, site);
  server.activate();
  assert.equal((await post("/pc/info")).status, 200);
  assert.equal((await fetch(origin + "/pc")).status, 200);
});

test("T20・T21 接続成立だけで確認し、応答のないタブは保留して受付を戻す", async () => {
  const { tray, hello, answer } = fixture();
  let checks = 0;
  tray.connected = () => checks++;
  const pc = browserAccess(tray, site, 47831);
  tray.prompt = id => pc.decide(id, true);
  const signal = new AbortController().signal;
  pc.enable();
  const pair = challenge.parse(await pc.exchange("start", hello(), undefined, signal));
  const reply = await pc.exchange("finish", answer(pair), undefined, signal);
  assert.ok("token" in reply);
  const token = reply.token;
  const renew = challenge.parse(await pc.exchange("start", hello("renew", pair.permit), token, signal));
  await pc.exchange("finish", answer(renew), token, signal);
  assert.equal(checks, 1);
  const first = pc.prepare(40);
  assert.equal(await pc.prepare(), false);
  assert.equal(pc.reply(token, random(), true), false);
  assert.deepEqual(await pc.exchange("start", hello("resume", pair.permit), undefined, signal), { reason: "busy" });
  assert.equal(await first, false);
  assert.equal(pc.switching(), false);
  pc.close(token);
  assert.ok(await pc.prepare());
  pc.release();
  pc.stop();
});

test("T07 署名の入力順・方向を固定し、拒否、期限、別の接続先、再利用を拒む", async () => {
  let now = 100, accept = false, prompts = 0;
  const { tray, hello, answer } = fixture();
  const pc = browserAccess(tray, site, 47831, () => now);
  const signal = new AbortController().signal;
  tray.prompt = (id, code) => {
    assert.match(code, /^\d{6}$/);
    prompts++;
    pc.decide(random(), true);
    pc.decide(id, accept);
  };
  const start = (data = hello()) => pc.exchange("start", data, undefined, signal);
  const ask = async () => challenge.parse(await start());
  const finish = (data: unknown) => pc.exchange("finish", data, undefined, signal);
  assert.deepEqual(await start(), { reason: "closed" });
  pc.enable();
  const a = await ask();
  const bytes = transcript(a, site, local, "computer");
  assert.deepEqual(JSON.parse(new TextDecoder().decode(bytes)),
    ["WorktreeBoard", "pair", "computer", 1, site, local, a.permit, a.client, a.computer, a.nonce, a.request]);
  assert.ok(verify("sha256", bytes, { key: tray.store.key, dsaEncoding: "ieee-p1363" }, Buffer.from(a.proof, "base64url")));
  assert.deepEqual(await finish(answer(a, local, site + ".invalid")), { reason: "invalid" });
  assert.deepEqual(await finish(answer(a)), { reason: "expired" });
  const b = await ask();
  now += 30_000;
  assert.deepEqual(await finish(answer(b)), { reason: "expired" });
  assert.deepEqual(await finish(answer(await ask())), { reason: "denied" });
  assert.equal(prompts, 1);
  assert.equal(tray.store.permits.length, 0);
  now += 270_000;
  assert.deepEqual(await start(), { reason: "closed" });
  pc.enable();
  accept = true;
  const c = await ask();
  const reply = await finish(answer(c));
  assert.ok("token" in reply);
  assert.deepEqual(await finish(answer(c)), { reason: "expired" });
  assert.deepEqual(await start({ ...hello("resume", c.permit), client: serializeKey(key()) }), { reason: "revoked" });
  assert.deepEqual(await start(), { reason: "closed" });
  assert.equal(prompts, 2);
  pc.stop();
});

test("T08 一時承認は保存せず、同じセッションだけを更新し、期限後は失効する", async () => {
  const { tray, hello, answer } = fixture();
  let now = 100;
  const pc = browserAccess(tray, site, 47831, () => now);
  const signal = new AbortController().signal;
  const begin = (data: Hello, token?: string) => pc.exchange("start", data, token, signal);
  tray.prompt = id => pc.decide(id, true);
  pc.enable();
  const one = challenge.parse(await begin(hello("once")));
  const reply = await pc.exchange("finish", answer(one), undefined, signal);
  assert.ok("token" in reply);
  assert.equal(tray.store.permits.length, 0);
  assert.deepEqual(await begin(hello("resume", one.permit)), { reason: "revoked" });
  now += 240_000;
  const renew = hello("renew", one.permit);
  assert.deepEqual(await begin(renew, random()), { reason: "expired" });
  const next = challenge.parse(await begin(renew, reply.token));
  const result = await pc.exchange("finish", answer(next), reply.token, signal);
  assert.ok("token" in result && result.token === reply.token);
  now += 100_000;
  challenge.parse(await begin(renew, reply.token));
  now += 200_000;
  assert.deepEqual(await begin(renew, reply.token), { reason: "expired" });
  for (let i = 0; i < 16; i++) await begin(hello("resume", random()));
  assert.deepEqual(await begin(hello()), { reason: "busy" });
  pc.stop();
});

test("T08 DPAPI で保護した許可を同じ DB とサイトでのみ再利用する", { skip: process.platform !== "win32" }, t => {
  const lab = createLab();
  t.after(lab.close);
  const file = join(lab.data, "架空.sqlite");
  writeFileSync(file, "");
  const first = permissionStore(file, site, lab.data);
  const permits = [{ id: random(), client: serializeKey(key()) }];
  first.save(47831, permits);
  const again = permissionStore(file, site, lab.data);
  assert.equal(again.port, 47831);
  assert.equal(serializeKey(again.key), serializeKey(first.key));
  assert.deepEqual(again.permits, permits);
  assert.deepEqual(permissionStore(file, site + ".invalid", lab.data).permits, []);
});

test("T09・T10 個別取消で該当する SSE と API を終了し、他の許可を残す。常駐版で旧資格を拒否", async t => {
  const { tray, hello, answer } = fixture();
  const server = await serve(samples(t), 0, undefined, undefined, site, undefined, tray);
  t.after(() => server.close());
  const { origin, access } = server;
  assert.ok(access);
  tray.prompt = id => access.decide(id, true);
  const api = (token: string, path = "overview") => fetch(origin + "/api/" + path, { headers: { authorization: "Bearer " + token } });
  const post = (path: string, input: unknown, token = "", from = origin) => fetch(origin + "/pc/" + path, {
    method: "POST", headers: { origin: from, "sec-fetch-site": "same-origin", "content-type": "application/json",
      ...(token ? { authorization: "Bearer " + token } : {}) }, body: JSON.stringify(input),
  });
  assert.equal((await api(server.token)).status, 401);
  assert.equal((await post("connect", {}, server.token)).status, 404);
  assert.equal((await post("start", hello(), "", site)).status, 403);
  assert.deepEqual(await (await post("start", { ...hello(), version: 2 })).json(), { reason: "version" });
  async function connect(data: Hello) {
    const value = challenge.parse(await (await post("start", data)).json());
    const reply = await (await post("finish", answer(value, origin))).json();
    assert.equal((await api(reply.token)).status, 200);
    return { token: reply.token, id: value.permit };
  }
  access.enable();
  const first = await connect(hello());
  const tab = await connect(hello("resume", first.id));
  access.enable();
  const other = await connect(hello());
  const events = await api(first.token, "events");
  const ended = events.text();
  access.revoke(first.id);
  assert.match(await ended, /event: disconnected/);
  assert.equal((await api(first.token)).status, 401);
  assert.equal((await api(tab.token)).status, 401);
  assert.equal((await api(other.token)).status, 200);
  await post("close", {}, other.token);
  assert.equal((await api(other.token)).status, 401);
});
