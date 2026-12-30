import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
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
    await fetch(target + valid);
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
