import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, webcrypto } from "node:crypto";
import { createServer } from "node:http";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { chromium, firefox, type BrowserContext, type Page } from "playwright-core";

const site = "https://board.example.com";
const other = "https://elsewhere.example.com";

// HTTPS の応答だけを置き換える。鍵の生成、保存、署名は実ブラウザで行う。
async function visit(context: BrowserContext, origin = site) {
  const page = await context.newPage();
  await page.goto(origin);
  return page;
}

async function sign(page: Page, challenge: string, create = false) {
  return page.evaluate(async ({ challenge, create }) => {
    const db = await new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open("probe", 1);
      request.onupgradeneeded = () => request.result.createObjectStore("keys");
      request.onsuccess = () => resolve(request.result);
      request.onerror = () => reject(request.error);
    });
    try {
      const pair = await new Promise<CryptoKeyPair | undefined>((resolve, reject) => {
        const read = db.transaction("keys").objectStore("keys").get("sample");
        read.onsuccess = () => resolve(read.result);
        read.onerror = () => reject(read.error);
      });
      if (!pair && !create) return null;
      const keys = pair ?? await crypto.subtle.generateKey(
        { name: "ECDSA", namedCurve: "P-256" }, false, ["sign", "verify"]);
      if (!pair) {
        const tx = db.transaction("keys", "readwrite");
        tx.objectStore("keys").add(keys, "sample");
        await new Promise<void>((ok, fail) => {
          tx.oncomplete = () => ok();
          tx.onabort = () => fail(tx.error);
        });
      }
      const signature = await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" },
        keys.privateKey, new TextEncoder().encode(challenge));
      return { extractable: keys.privateKey.extractable, publicKey: await crypto.subtle.exportKey("jwk", keys.publicKey),
        signature: Array.from(new Uint8Array(signature)) };
    } finally { db.close(); }
  }, { challenge, create });
}

async function frame(page: Page, origin: string, timeout: number) {
  return page.evaluate(({ origin, timeout }) => new Promise<boolean>(resolve => {
    const pc = document.createElement("iframe");
    pc.allow = "local-network-access; loopback-network";
    const done = (ok: boolean) => {
      clearTimeout(timer);
      removeEventListener("message", receive);
      pc.remove();
      resolve(ok);
    };
    const receive = (event: MessageEvent) => {
      if (event.origin === origin && event.source === pc.contentWindow && event.data === "ready") done(true);
    };
    const timer = setTimeout(() => done(false), timeout);
    addEventListener("message", receive);
    pc.src = origin + "/pc";
    document.body.append(pc);
  }), { origin, timeout });
}

async function connect(tab: Page, origin: string) {
  const denied = await tab.evaluate(async () => {
    for (const name of ["loopback-network", "local-network-access"]) {
      const status = await navigator.permissions.query({ name: name as PermissionName }).catch(() => null);
      if (status?.state === "denied") return true;
    }
    return false;
  });
  return !denied && frame(tab, origin, 5000);
}

for (const channel of ["chrome", "msedge", "firefox"]) {
  test("T02 鍵の隔離・再利用とループバック許可 " + channel, { timeout: 90000 }, async t => {
    const profile = mkdtempSync(join(realpathSync.native(tmpdir()), "board-profile-"));
    let context: BrowserContext;
    t.after(async () => {
      await context?.close();
      assert.equal(realpathSync.native(profile), profile);
      rmSync(profile, { recursive: true, maxRetries: 5 });
    });
    let hits = 0;
    const server = createServer((req, res) => {
      if (req.url !== "/pc") return res.writeHead(404).end();
      hits++;
      res.writeHead(200, { "Content-Type": "text/html", "Cache-Control": "no-store",
        "Content-Security-Policy": "frame-ancestors " + site });
      res.end('<script>parent.postMessage("ready", "' + site + '")</script>');
    });
    await new Promise<void>(ok => server.listen(0, "127.0.0.1", ok));
    t.after(() => { server.close(); server.closeAllConnections(); });
    const address = server.address();
    assert.ok(address && typeof address !== "string");
    const pc = "http://127.0.0.1:" + address.port;
    const start = async () => {
      const context = channel === "firefox"
        ? await firefox.launchPersistentContext(profile, { headless: true })
        : await chromium.launchPersistentContext(profile, { channel, headless: true });
      await context.route("https://**/*", route => [site, other].includes(new URL(route.request().url()).origin)
        ? route.fulfill({ headers: { "Content-Security-Policy": "treat-as-public-address" }, contentType: "text/html; charset=utf-8", body: "<body>共有一覧</body>" }) : route.abort());
      return context;
    };
    context = await start();
    t.diagnostic(channel + " " + context.browser()?.version());
    const first = await visit(context);
    const initial = await sign(first, randomUUID(), true);
    assert.ok(initial && !initial.extractable);
    const publicKey = await webcrypto.subtle.importKey("jwk", initial.publicKey,
      { name: "ECDSA", namedCurve: "P-256" }, false, ["verify"]);
    const check = async (tab: Page) => {
      const nonce = randomUUID();
      const result = await sign(tab, nonce);
      assert.ok(result && !result.extractable);
      assert.equal(await webcrypto.subtle.verify({ name: "ECDSA", hash: "SHA-256" },
        publicKey, Uint8Array.from(result.signature), Buffer.from(nonce)), true);
      assert.ok(await frame(tab, pc, 5000), "許可したフレームからの応答なし");
    };
    assert.equal(await sign(await visit(context, other), randomUUID()), null);
    assert.equal(hits, 0);
    await context.grantPermissions(["local-network-access"], { origin: site });
    await check(first);
    await check(await visit(context));
    await context.close();
    context = await start();
    await context.grantPermissions(["local-network-access"], { origin: site });
    const reopened = await visit(context);
    await check(reopened);
    const before = hits;
    await context.clearPermissions();
    await context.grantPermissions([], { origin: site });
    await reopened.reload();
    const permission = await reopened.evaluate(async () => {
      const name = "loopback-network" as PermissionName;
      return (await navigator.permissions.query({ name }).catch(() => null))?.state ?? "権限照会未対応";
    });
    t.diagnostic(permission);
    const reached = await frame(reopened, pc, 1800);
    t.diagnostic("拒否指定後の到達件数 " + (hits - before));
    assert.equal(await reopened.locator("body").innerText(), "共有一覧");
    if (channel !== "firefox") {
      assert.equal(reached, false, "拒否が適用されていません");
      assert.equal(hits, before);
    }
    // Firefox の試験プロファイルでは拒否と応答が両立する。拒否を検出したら要求自体を出さない。
    const count = hits;
    assert.equal(permission, "denied");
    assert.equal(await connect(reopened, pc), false);
    assert.equal(hits, count);
    await context.clearPermissions();
    await context.grantPermissions(["local-network-access"], { origin: site });
    await reopened.reload();
    assert.ok(await connect(reopened, pc));
    await reopened.evaluate(() => new Promise<void>((resolve, reject) => {
      const remove = indexedDB.deleteDatabase("probe");
      remove.onsuccess = () => resolve();
      remove.onerror = () => reject(remove.error);
    }));
    assert.equal(await sign(reopened, randomUUID()), null);
  });
}
