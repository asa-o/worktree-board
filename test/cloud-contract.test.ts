import assert from "node:assert/strict";
import test from "node:test";
import { readFileSync } from "node:fs";
import { alias, decode, limit, packet, receipt, registration } from "../src/cloud-contract/sync.ts";

const example = JSON.parse(readFileSync("docs/firebase-sync.md", "utf8").split("```json")[1]!.split("```")[0]!);
test("C1 同期仕様の例を送受信し、未知キー・生の識別子・複製・上限超過を拒否", () => {
  assert.deepEqual(decode(Buffer.from(JSON.stringify(example))), example);
  const row = example.rows[0];
  for (const addition of [
    { ...example, extra: true }, { ...example, seq: Number.MAX_SAFE_INTEGER + 1 },
    { ...example, rows: [row, row] }, { ...example, signals: Array(21).fill(example.signals[0]) },
    { ...example, capturedAt: "2020-01-01" }, { ...example, deviceId: "repo_fake" },
    { ...example, signals: [{ ...example.signals[0], revision: undefined }] },
    ...[{ git: { ...row.git, head: "a".repeat(40) } }, { placeId: "wt_fake" }, { path: "fake" },
      { task: { ...row.task, taskId: "task_fake" } }, { activity: [{ ...row.activity[0], key: "session_fake" }] },
      { text: { subject: "fake" } }, { text: { remaining: "あ".repeat(401) } }].map(r => ({ ...example, rows: [{ ...row, ...r }] })),
  ]) assert.equal(packet.safeParse(addition).success, false);
  assert.equal(decode(Buffer.alloc(limit + 1)), null);
  assert.equal(decode(Buffer.from([255])), null);
  assert.equal(receipt.safeParse({ acceptedSeq: 42, receivedAt: example.capturedAt, duplicate: false, rows: [] }).success, false);
  assert.equal(registration.safeParse({ ...example, secret: "fake" }).success, false);
});
test("C1 別名と任意項目は送受信で共通の検査を通す", () => {
  for (const value of ["C:\\fake", "/tmp/file", "https://example.invalid", "session_fake", "turn_fake", "x\u0000a",
    "password=fiction", "Bearer fake", "a".repeat(40), example.deviceId, "repo_fake", "ghp_" + "a".repeat(24)]) {
    assert.equal(alias.safeParse(value).success, false);
    assert.equal(packet.safeParse({ ...example, rows: [{ ...example.rows[0], text: { title: value } }] }).success, false);
  }
  assert.ok(packet.safeParse({ ...example, rows: [{ ...example.rows[0], text: { branch: "feature/search" } }] }).success);
});
