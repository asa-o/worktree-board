import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { planVersionCleanup } from "../../desktop/versions.ts";
import { publish } from "../../desktop/deploy.ts";
import { createLab } from "../../src/probe/lab.ts";
import { setupLink } from "../../src/remote/installer.ts";
import { currentRelease, filename, verifyRelease } from "../windows.ts";
import { stage } from "../stage.ts";

test("初回導入分、現行版、追加ファイルと不正な一覧を残し、旧版だけを整理", t => {
  const lab = createLab();
  t.after(lab.close);
  const dir = (version: number) => join(lab.data, "versions/1.0." + version);
  const node = (version: number) => join(dir(version), "node.exe");
  for (const n of [1, 2, 3, 4, 5]) {
    mkdirSync(dir(n), { recursive: true });
    writeFileSync(node(n), "架空");
    if (n !== 1) writeFileSync(join(dir(n), "owned.json"), JSON.stringify(n === 2 ? ["node.exe", "../data"] : ["node.exe"]));
  }
  const extra = join(dir(3), "extra.txt");
  writeFileSync(extra, "保持");
  planVersionCleanup(dir(4))();
  assert.deepEqual([1, 2, 3, 4, 5].map(n => existsSync(node(n))), [true, true, false, true, true]);
  const clean = planVersionCleanup(dir(1), true);
  assert.equal(existsSync(node(4)), true);
  clean();
  assert.deepEqual([1, 2, 3, 4, 5].map(n => existsSync(node(n))), [true, true, false, false, false]);
  assert.equal(readFileSync(extra, "utf8"), "保持");
});

// 配備先は一時ディレクトリ内。Firebase CLI、実際の接続設定や常駐プロセスを使わない。
test("個人用の初回配布、配備中断、Web 単独配備、次版と鍵の引き継ぎ", async t => {
  const lab = createLab();
  t.after(lab.close);
  const root = lab.data, prod = join(root, "production"), dir = join(root, "personal");
  const projectId = "private-sample-board", boardDomain = "solo.example.invalid";
  const target = { projectId, boardDomain, region: "asia-northeast1" };
  mkdirSync(prod);
  const write = (name: string, data: unknown) => writeFileSync(join(prod, "firebase-" + name + ".json"), JSON.stringify(data));
  write("target", target);
  write("web", { projectId, authDomain: boardDomain, apiKey: "AIza" + "x".repeat(35),
    messagingSenderId: "123456", appId: "1:123456:web:abcd", vapidPublicKey: "" });
  write("server", { ownerUid: "test-only", pushEnabled: false, serviceAccounts: Object.fromEntries(
    ["ingest", "owner", "delivery", "maintenance"].map(k => [k, "fiction-" + k + "@" + projectId + ".iam.gserviceaccount.com"])) });
  const read = (tag: string) => async (path: string, project = projectId) => {
    assert.equal(project, projectId);
    const out = join(path, "hosting/dist");
    const info = JSON.parse(readFileSync(join(out, "updates/stable/latest.json"), "utf8"));
    const link = setupLink(info, "https://" + boardDomain);
    assert.equal(link.version, tag);
    assert.deepEqual(readdirSync(join(out, "downloads")), [tag]);
    assert.deepEqual(readdirSync(join(out, "downloads", tag)), [filename, filename + ".sig"]);
    assert.equal(readdirSync(out, { recursive: true }).some(file => /dpapi|\.key|build\.json/.test(String(file))), false);
    const active = currentRelease(dir);
    if (active) verifyRelease(readFileSync(join(out, link.path)), info.platforms["windows-x86_64"].signature, active.publicKey, tag);
  };
  assert.equal(await publish(root, read("1.0.1")), "1.0.1");
  const first = currentRelease(dir)!;
  assert.equal(first.version, "1.0.1");
  await assert.rejects(publish(root, async path => {
    await read("1.0.2")(path);
    throw new Error("配備中断");
  }), /配備中断/);
  assert.deepEqual(currentRelease(dir), first);
  const key = join(dir, "owner.dpapi");
  renameSync(key, key + ".held");
  await stage(root, projectId, read("1.0.1"));
  await assert.rejects(publish(root, async () => assert.fail()), /配布元の鍵/);
  assert.equal(existsSync(key), false);
  renameSync(key + ".held", key);
  write("target", { ...target, boardDomain: "other.example.invalid" });
  await assert.rejects(publish(root, async () => assert.fail()), /配布元/);
  write("target", target);
  assert.equal(await publish(root, read("1.0.3")), "1.0.3");
  assert.equal(currentRelease(dir)!.publicKey, first.publicKey);
  assert.deepEqual(readdirSync(join(dir, "windows")), ["1.0.1", "1.0.3"]);
  await stage(root, projectId, async path => {
    await read("1.0.3")(path);
    // 初版に固定した公開鍵・接続先で次版を検証する。実行はしない。
    execFileSync("cargo", ["test", "--release", "--locked", "--features", "resident", "--bin", "worktree-board",
      "--", "--ignored", "--exact", "update::tests::verify_personal"], {
      cwd: "desktop", stdio: "inherit", windowsHide: true, env: { ...process.env,
        WTB_RELEASE_ORIGIN: "https://" + boardDomain, WTB_RELEASE_PERSONAL: "1", WTB_RELEASE_VERSION: first.version,
        WTB_RELEASE_BINDING: createHash("sha256").update(JSON.stringify(first.target)).digest("hex"),
        W0_PUBLIC_KEY: first.publicKey, WTB_TEST_HOSTING: join(path, "hosting/dist"),
        TAURI_CONFIG: JSON.stringify({ version: first.version, productName: "Worktree Board", identifier: "net.worktreeboard.personal" }),
      },
    });
  });
  assert.equal(readdirSync(dir).some(name => name.startsWith("build-")), false);
  writeFileSync(join(dir, "windows/1.0.3", filename + ".sig"), "bad");
  await assert.rejects(stage(root, projectId, async () => assert.fail()), /配布物/);
});
