import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createLab } from "../../src/probe/lab.ts";
import { stage } from "../stage.ts";
import { checkDomain } from "./domain.ts";

test("C1 配備用の隔離と公開ファイル、異常終了時の整理を点検", async t => {
  const lab = createLab();
  t.after(lab.close);
  const root = lab.data;
  const projectId = "fictional-board";
  const ownerUid = "only-on-server-fixture";
  const config = join(root, "production");
  mkdirSync(config);
  const write = (k: string, data: unknown) => writeFileSync(join(config, "firebase-" + k + ".json"), JSON.stringify(data));
  write("target", { projectId, region: "asia-northeast1", boardDomain: "board.example.com" });
  write("web", { projectId, authDomain: "board.example.com", apiKey: "AIza" + "x".repeat(35),
    messagingSenderId: "123456", appId: "1:123456:web:abcd", vapidPublicKey: "" });
  write("server", { ownerUid, pushEnabled: false, serviceAccounts: Object.fromEntries(
    ["ingest", "owner", "delivery", "maintenance"].map(k => [k, "fiction-" + k + "@" + projectId + ".iam.gserviceaccount.com"])) });
  write("untouched", { fake: "sample-excluded" });
  await assert.rejects(stage(root, "different", async () => assert.fail()));
  const interruption = new Error("試験用の中断");
  await stage(root, projectId, async path => {
    const runtime = JSON.parse(readFileSync(join(path, "functions/package.json"), "utf8"));
    const entry = readFileSync(join(path, "functions", runtime.main), "utf8");
    assert.match(entry, /export const windowsApi/);
    assert.doesNotMatch(entry, /export const (ingest|owner|maintenance)/);
    assert.equal(readFileSync(join(path, "firestore.rules"), "utf8"), readFileSync("firebase/windows.rules", "utf8"));
    assert.ok(!readdirSync(path).includes("hosting"));
    const vars = readFileSync(join(path, "functions/.env." + projectId), "utf8");
    assert.deepEqual(vars.trim().split("\n").map(v => v.split("=")[0]), ["BOARD_REGION", "BOARD_OWNER_UID", "BOARD_OWNER_SERVICE_ACCOUNT"]);
  }, true);
  await assert.rejects(stage(root, projectId, async path => {
    const cli = JSON.parse(readFileSync(join(path, "firebase.json"), "utf8"));
    assert.equal(cli.hosting.public, "hosting/dist");
    assert.ok(cli.functions.ignore.includes(".env*"));
    assert.equal(cli.functions.source, "functions");
    const items = readdirSync(path, { recursive: true, withFileTypes: true }).filter(f => f.isFile());
    const files = new Set(items.map(f => join(f.parentPath, f.name)));
    const runtime = JSON.parse(readFileSync(join(path, "functions/package.json"), "utf8"));
    assert.ok(files.has(join(path, "functions", runtime.main)));
    let found = 0;
    for (const f of items) {
      assert.ok(!/\.ts$|\.map$|\.sqlite|\.dpapi|\.log$|firebase-.*\.json/.test(f.name));
      const text = readFileSync(join(f.parentPath, f.name), "utf8");
      if (f.name.endsWith(".js") && f.parentPath.includes("functions")) {
        for (const [, specifier] of text.matchAll(/(?:from|import)\s+["']([^"']+)["']/g)) {
          if (specifier!.startsWith(".")) {
            assert.ok(files.has(resolve(f.parentPath, specifier!)), "依存先が配備対象外です");
          } else if (!specifier!.startsWith("node:")) {
            assert.ok(Object.hasOwn(runtime.dependencies, specifier!.split("/")[0]!));
          }
        }
      }
      if (f.name === ".env." + projectId) {
        assert.ok(text.includes(ownerUid) && text.includes("BOARD_PUSH_ENABLED=false"));
        assert.match(text, /^BOARD_WEB_ORIGIN=https:\/\/board\.example\.com$/m);
        found++;
      } else {
        assert.ok(!text.includes(ownerUid) && !text.includes("sample-excluded"));
        if (f.parentPath.includes("hosting") && f.name.endsWith(".js") && !f.name.startsWith("manage-")) {
          assert.ok(!/X-Board-Session|v2\/session|notices\/read|閲覧を許可しますか|通知先を解除|ワークツリーを削除|対応済みにする/.test(text),
            "閲覧用ビルドに管理・編集経路が含まれています");
        }
        if (f.parentPath.includes("hosting")) {
          assert.ok(!/BOARD_OWNER_UID|BOARD_PUSH_ENABLED|serviceAccounts|\.iam\.gserviceaccount\.com|\/api\/repositories/.test(text));
        }
      }
    }
    assert.equal(found, 1);
    assert.ok(items.some(i => i.name === "sw.js"));
    await t.test("配備用の両画面は独自ドメインのみで起動し、旧 URL の通知登録を停止する",
      () => checkDomain(join(path, "hosting/dist")));
    throw interruption;
  }), e => e === interruption);
  assert.deepEqual(readdirSync(join(root, "staging")), []);
});
