import assert from "node:assert/strict";
import test from "node:test";
import { deploySettings } from "../firebase/config.ts";
import { demo, production } from "../src/cloud-contract/environment.ts";

test("実配備は demo・不一致・仮値・未知キーを拒否。ブラウザへサーバー設定を渡さない", () => {
  assert.ok(!production.safeParse({ projectId: demo, region: "asia-northeast1" }).success);
  const projectId = "fictional-board";
  const t = { projectId, region: "asia-northeast1", boardDomain: "board.example.com" };
  const w = { projectId, authDomain: t.boardDomain, apiKey: "AIza" + "x".repeat(35),
    messagingSenderId: "123456", appId: "1:123456:web:abcd", vapidPublicKey: "" };
  const s = { ownerUid: "only-for-server", pushEnabled: false, serviceAccounts: Object.fromEntries(
    ["ingest", "owner", "delivery", "maintenance"].map(k => [k, "fiction-" + k + "@" + projectId + ".iam.gserviceaccount.com"])) };
  const { env, client } = deploySettings(projectId, t, w, s);
  assert.equal(env.BOARD_REGION, t.region);
  assert.equal(env.BOARD_WEB_ORIGIN, "https://board.example.com");
  assert.throws(() => deploySettings(projectId, { projectId, region: t.region }, w, s));
  for (const domain of ["fictional-board.firebaseapp.com", "site.web.app", "web.app", "test.hosted.app",
    "https://board.example.com", "board.example.com/", "board.example.com:443", "board.example.com#pc=1",
    "board.example.com@bad.example.com", "board.example.com.", "board.example.com\n", "localhost", "127.0.0.1",
    "*.example.com", "a..com", "a.-example.com", "a-.example.com", "Board.Example.com"]) {
    assert.throws(() => deploySettings(projectId, { ...t, boardDomain: domain }, { ...w, authDomain: domain }, s), domain);
  }
  assert.deepEqual(client, { ...w, region: t.region });
  const flags = { v2Enabled: "BOARD_V2_ENABLED", historyEnabled: "BOARD_HISTORY_ENABLED", managementEnabled: "BOARD_MANAGEMENT_ENABLED" } as const;
  for (const [key, value] of Object.entries(flags)) {
    const off = deploySettings(projectId, t, w, { ...s, [key]: false });
    for (const flag of Object.values(flags)) {
      assert.equal(env[flag], "true");
      assert.equal(off.env[flag], String(flag !== value));
    }
    assert.deepEqual(off.client, client);
    assert.throws(() => deploySettings(projectId, t, w, { ...s, [key]: "false" }));
  }
  assert.throws(() => deploySettings("different", t, w, s));
  for (const extra of [{ projectId: "different" }, { ownerUid: "" }, { authDomain: "example.invalid" }, { apiKey: "demo-only" }]) {
    assert.throws(() => deploySettings(projectId, t, { ...w, ...extra }, s));
  }
  for (const extra of [{ ownerUid: "foo\nbar" }, { serviceAccounts: {} }, { secret: true }, { pushEnabled: true }]) {
    assert.throws(() => deploySettings(projectId, t, w, { ...s, ...extra }));
  }
});
