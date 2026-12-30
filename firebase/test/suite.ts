import assert from "node:assert/strict";
import test from "node:test";
import { api, auth, checkHosts, firestore, origin } from "./demo.ts";

checkHosts();
test("Hosting のボード・共有管理と公開ファイルに検索除外を指定", async () => {
  const policy = "noindex, nofollow, nosnippet";
  const paths = new Set(["/", "/index.html", "/manage.html", "/board-config.json", "/sw.js", "/manifest.webmanifest", "/board.svg"]);
  for (const path of paths) {
    const res = await fetch(origin + path, { redirect: "error" });
    assert.equal(res.status, 200, path);
    assert.equal(res.headers.get("x-robots-tag"), policy, path);
    assert.equal(res.headers.get("x-content-type-options"), "nosniff", path);
    assert.equal(res.headers.get("referrer-policy"), "no-referrer", path);
    assert.equal(res.headers.get("x-frame-options"), "DENY", path);
    assert.equal(res.headers.get("cache-control"), "no-cache", path);
    const body = await res.text();
    if (path === "/" || path.endsWith(".html")) {
      const head = body.split("</head>")[0]!;
      assert.ok(head.includes(`<meta name="robots" content="${policy}">`), path);
      // ビルドごとに名前が変わる JS と CSS も同じ配信ルールで確認する。
      for (const match of head.matchAll(/(?:src|href)="(\/assets\/[^"]+)"/g)) paths.add(match[1]!);
    }
  }
  assert.ok([...paths].some(path => path.endsWith(".css")));
  assert.ok([...paths].some(path => path.startsWith("/assets/") && path.endsWith(".js")));
});

test("C2 四つのエミュレーターに接続し、直接アクセスと未認証を拒否", async () => {
  assert.match(await (await fetch(origin)).text(), /Worktree Board/);
  const sign = await fetch(auth + "/identitytoolkit.googleapis.com/v1/accounts:signUp?key=demo-only", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: '{"returnSecureToken":true}',
  });
  assert.equal(sign.status, 200);
  const { idToken } = await sign.json();
  assert.ok(idToken);
  for (const method of ["GET", "PATCH"]) {
    const res = await fetch(firestore + "/devices/fake", {
      method, headers: { Authorization: "Bearer " + idToken, "Content-Type": "application/json" },
      body: method === "PATCH" ? '{"fields":{}}' : null,
    });
    assert.equal(res.status, 403);
  }
  for (const path of ["owner/v1/summary", "ingest/v1/sync"]) {
    const res = await fetch(api + path, path.startsWith("owner") ? { headers: { origin } } : { method: "POST" });
    assert.ok([401, 403].includes(res.status), String(res.status));
    assert.equal(res.headers.get("cache-control"), "private, no-store");
  }
});
import "./identity.ts";
import "./remote.ts";
import "./sync.ts";
import "./graphs.ts";
import "./journey.ts";
import "./recovery.ts";
import "./sender.ts";
import { call, login } from "./client.ts";
import { verifyRevocation } from "../functions/test/verify.ts";
test("C2 失効済みのセッションを拒否", async () => {
  const token = await login();
  await verifyRevocation();
  assert.equal((await call(token, "summary")).status, 401);
});
import "./delivery.ts";
import "./personal.ts";
