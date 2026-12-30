import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { cpSync, mkdirSync, readFileSync, readdirSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { createLab } from "../../src/probe/lab.ts";
import { setupLink } from "../../src/remote/installer.ts";
import { inspectArchive, verifyRelease } from "../windows.ts";
import { stage } from "../stage.ts";

test("T17〜T19 Windows 版の保持・撤回・再配備と署名、環境の分離", async t => {
  const name = process.argv[2]!;
  assert.match(name, /^w5-[\w-]{6}$/);
  const build = resolve("desktop/out", name);
  const lab = createLab();
  t.after(lab.close);
  const root = lab.data, prod = join(root, "production");
  const config = JSON.parse(readFileSync(join(build, "windows.json"), "utf8"));
  const { projectId, boardDomain } = config.target;
  mkdirSync(prod);
  const write = (file: string, data: unknown) => writeFileSync(join(prod, file + ".json"), JSON.stringify(data));
  write("firebase-target", config.target);
  write("firebase-web", { projectId, authDomain: boardDomain, apiKey: "AIza" + "x".repeat(35),
    messagingSenderId: "123456", appId: "1:123456:web:abcd", vapidPublicKey: "" });
  write("firebase-server", { windowsRequired: true, ownerUid: "test-only", pushEnabled: false, serviceAccounts: Object.fromEntries(
    ["ingest", "owner", "delivery", "maintenance"].map(k => [k, "fiction-" + k + "@" + projectId + ".iam.gserviceaccount.com"])) });
  await assert.rejects(stage(root, projectId, async () => assert.fail(), "test"), /ENOENT|配布物/);
  cpSync(join(build, "windows"), join(prod, "windows"), { recursive: true });
  write("windows", config);
  await assert.rejects(stage(root, projectId, async () => assert.fail()), /配布物/);
  const inspect = () => inspectArchive(prod, config.target, "test");
  const exe = "WorktreeBoard-x64-setup.exe";
  const folder = join(prod, "windows/0.0.1");
  const file = join(folder, exe);
  const check = async (tag: string) => stage(root, projectId, async path => {
    const out = join(path, "hosting/dist");
    const data = JSON.parse(readFileSync(join(out, "updates/stable/latest.json"), "utf8"));
    const link = setupLink(data, "https://" + boardDomain);
    assert.equal(link.version, tag);
    assert.equal(readFileSync(join(out, link.path + ".sig"), "utf8"), data.platforms["windows-x86_64"].signature);
    assert.throws(() => setupLink(data, "https://other.example.com"));
    assert.deepEqual(readdirSync(join(out, "downloads")), ["0.0.1", "0.0.2"]);
    for (const item of config.releases) {
      const bytes = readFileSync(join(out, "downloads", item.version, exe));
      assert.equal(createHash("sha256").update(bytes).digest("hex"), item.sha256);
    }
  }, "test");
  await check("0.0.2");
  await check("0.0.2");
  write("windows", { ...config, current: "0.0.1" });
  await check("0.0.1");
  write("windows", { ...config, current: "0.0.3" });
  assert.throws(inspect);
  write("windows", config);
  assert.throws(() => inspectArchive(prod, { ...config.target, boardDomain: "other.example.com" }, "test"));
  writeFileSync(join(folder, "extra.txt"), "架空の非公開データ");
  assert.throws(inspect);
  unlinkSync(join(folder, "extra.txt"));
  renameSync(file + ".sig", join(prod, "held"));
  assert.throws(inspect);
  renameSync(join(prod, "held"), file + ".sig");
  const bytes = readFileSync(file), sig = readFileSync(file + ".sig", "utf8");
  assert.throws(() => verifyRelease(bytes, sig, config.publicKey, "0.0.2"));
  const key = Buffer.from(config.publicKey, "base64").toString().trim().split("\n");
  const other = Buffer.from(key[1]!, "base64");
  other[30] = other[30]! ^ 1;
  assert.throws(() => verifyRelease(bytes, sig,
    Buffer.from(key[0] + "\n" + other.toString("base64")).toString("base64"), "0.0.1"));
  bytes[120] = bytes[120]! ^ 1;
  assert.throws(() => verifyRelease(bytes, sig, config.publicKey, "0.0.1"));
  writeFileSync(file, bytes);
  assert.throws(inspect);
  assert.deepEqual(readdirSync(join(root, "staging")), []);
});
