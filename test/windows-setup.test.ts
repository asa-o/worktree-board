import assert from "node:assert/strict";
import { test } from "node:test";
import { supportsSetup, setupLink } from "../src/remote/installer.ts";
import { configuredTarget } from "../src/cloud/credentials.ts";
import { applyTarget } from "../src/board/startup.ts";
import { createLab } from "../src/probe/lab.ts";

test("T11 Windows 11 x64 だけを対象にし、情報不足・拒否・モバイル・ARM を推測で補わない", async () => {
  const hints = { platform: "Windows", mobile: false, getHighEntropyValues: async () =>
    ({ architecture: "x86", bitness: "64", platformVersion: "13.0.0" }) };
  assert.equal(await supportsSetup(hints), true);
  for (const input of [undefined, { ...hints, platform: "Linux" }, { ...hints, mobile: true },
    { ...hints, getHighEntropyValues: async () => { throw new Error(); } },
    ...[{ architecture: "arm" }, { bitness: "32" }, { platformVersion: "10.0.0" }, { platformVersion: "" }]
      .map(patch => ({ ...hints, getHighEntropyValues: async () => ({ ...await hints.getHighEntropyValues(), ...patch }) }))]) {
    assert.equal(await supportsSetup(input), false);
  }
});

test("T11 初回リンクは同じ配布元の指定版と対象ファイルだけを採用する", () => {
  const origin = "https://board.example.com";
  const path = "/downloads/1.2.3/WorktreeBoard-x64-setup.exe";
  const manifest = (url: string, version = "1.2.3", signature = "a".repeat(128)) =>
    ({ version, platforms: { "windows-x86_64": { url, signature } } });
  assert.deepEqual(setupLink(manifest(origin + path), origin), { path, version: "1.2.3" });
  for (const item of [manifest(origin + path, "2.0.0"), manifest(origin + path, "1.2.3", ""),
    manifest(origin + path + "?redirect=1"), manifest("https://other.example.com" + path),
    manifest(origin + "/downloads/../WorktreeBoard-x64-setup.exe", ".."), manifest(origin + path.toLowerCase())]) {
    assert.throws(() => setupLink(item, origin));
  }
});

test("T12 署名対象に含める設定は公開先3項目に限定し、既存の別設定を変更しない", t => {
  const lab = createLab();
  t.after(lab.close);
  const target = { projectId: "fictional-board", region: "asia-northeast1", boardDomain: "board.example.com" };
  assert.throws(() => applyTarget({ ...target, extra: "不要" }, lab.data));
  assert.equal(configuredTarget(lab.data), undefined);
  applyTarget(target, lab.data);
  applyTarget(target, lab.data);
  for (const patch of [{ projectId: "fictional-other" }, { region: "europe-west1" }, { boardDomain: "different.example.com" }]) {
    assert.throws(() => applyTarget({ ...target, ...patch }, lab.data));
    assert.deepEqual(configuredTarget(lab.data), target);
  }
});
