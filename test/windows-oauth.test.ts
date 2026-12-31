import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempDisposableSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { exchangeCode, loginConfig } from "../src/windows/probe/google.ts";
import { desktopLogin } from "../src/windows/probe/oauth.ts";

test("T02 一時ポートで別の戻り先・state 違い・複数コードを拒否し、1回だけ交換する", async () => {
  let challenge = "", target = "", count = 0;
  const result = await desktopLogin("sample", async url => {
    const params = url.searchParams;
    challenge = params.get("code_challenge")!;
    target = params.get("redirect_uri")!;
    const valid = "?code=sample&state=" + params.get("state");
    for (const path of [target + "?state=x&code=a", target + valid + "&code=b", target + "/bad" + valid]) {
      assert.equal((await fetch(path)).status, 400);
    }
    const response = await fetch(target + valid);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get("referrer-policy"), "no-referrer");
    assert.match(response.headers.get("content-security-policy") ?? "", /default-src 'none'/);
    const html = await response.text();
    assert.ok(html.includes("replaceState") && !html.includes("sample") && !html.includes(params.get("state")!));
  }, async body => {
    count++;
    assert.equal(createHash("sha256").update(body.get("code_verifier")!).digest("base64url"), challenge);
    assert.equal(body.get("redirect_uri"), target);
    assert.equal(body.get("code"), "sample");
    return "試験済み";
  }, AbortSignal.timeout(4000));
  assert.equal(result, "試験済み");
  assert.equal(count, 1);
  await assert.rejects(fetch(target));
});

test("T02 取消・時間切れでトークンを交換せず一時ポートを閉じる", async () => {
  for (const cancel of [true, false]) {
    let target = "";
    await assert.rejects(desktopLogin("sample", async url => {
      target = url.searchParams.get("redirect_uri")!;
      if (cancel) await fetch(target + "?error=access_denied&state=" + url.searchParams.get("state"));
    }, async () => assert.fail(), AbortSignal.timeout(cancel ? 4000 : 100)), cancel ? /中止/ : /期限/);
    await assert.rejects(fetch(target));
  }
});

test("T02 実認証用の設定は同一プロジェクトに限定し、独自ドメインの有無と照合する", () => {
  using dir = mkdtempDisposableSync(join(tmpdir(), "board-credentials-"));
  const base = join(dir.path, "WorktreeBoard/firebase");
  for (const folder of ["production", "windows"]) mkdirSync(join(base, folder), { recursive: true });
  const put = (name: string, data: unknown) => writeFileSync(join(base, name), JSON.stringify(data));
  const target = { projectId: "test-local-only", region: "us-central1" };
  const site = { projectId: target.projectId, authDomain: target.projectId + ".firebaseapp.com", apiKey: "dummy",
    appId: "1:123:web:dummy", messagingSenderId: "123", vapidPublicKey: "" };
  const installed = { project_id: target.projectId, token_uri: "https://oauth2.googleapis.com/token",
    client_id: "123-sample.apps.googleusercontent.com", client_secret: "fictional", redirect_uris: ["http://localhost"] };
  const check = () => loginConfig(dir.path);
  const reject = () => assert.throws(check, { message: "Windows 用 OAuth と Firebase 接続設定の種類・対象・保存先を確認してください。" });
  put("production/firebase-target.json", target);
  put("production/firebase-web.json", site);
  reject();
  put("windows/google-desktop.json", { web: installed });
  reject();
  for (const bad of [{ project_id: "different" }, { token_uri: "https://example.invalid" },
    { client_id: "321-other.apps.googleusercontent.com" }, { redirect_uris: [] }, { client_secret: "" }]) {
    put("windows/google-desktop.json", { installed: { ...installed, ...bad } });
    reject();
  }
  put("windows/google-desktop.json", { installed });
  assert.deepEqual(check().app, { projectId: site.projectId, apiKey: "dummy", appId: site.appId });
  put("production/firebase-target.json", { ...target, boardDomain: "board.example.com" });
  reject();
  put("production/firebase-web.json", { ...site, authDomain: "board.example.com" });
  assert.equal(check().clientId, installed.client_id);
});

test("T02 Google の交換先を固定し、失敗時の本文や資格を返さない", async () => {
  const form = new URLSearchParams({ code: "temporary", code_verifier: "sample" });
  const signal = AbortSignal.timeout(5000);
  const result = await exchangeCode(form, "fictional", signal, async (url, options) => {
    assert.equal(url, "https://oauth2.googleapis.com/token");
    assert.equal(options?.method, "POST");
    assert.equal(options?.redirect, "error");
    const data = new URLSearchParams(String(options?.body));
    assert.equal(data.get("client_secret"), "fictional");
    assert.equal(data.get("code_verifier"), "sample");
    return Response.json({ id_token: "sample", access_token: "other" });
  });
  assert.equal(result, "sample");
  assert.equal(form.has("client_secret"), false);
  await assert.rejects(exchangeCode(form, "fictional", signal, async () => new Response("private", { status: 400 })),
    { message: "Google のコード交換に失敗しました。" });
  await assert.rejects(exchangeCode(form, "fictional", signal, async () => Response.json({ access_token: "private" })),
    { message: "Google の ID トークンを取得できません。" });
});

test("T02 ブラウザ起動失敗時に詳細を転送せず、一時ポートも閉じる", async () => {
  let target = "";
  await assert.rejects(desktopLogin("sample", async url => {
    target = url.searchParams.get("redirect_uri")!;
    throw new Error("試験用のブラウザエラー");
  }, async () => assert.fail(), AbortSignal.timeout(4000)), { message: "ブラウザを起動できません。" });
  await assert.rejects(fetch(target));
});
