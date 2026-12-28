import assert from "node:assert/strict";
import { test } from "node:test";
import { activityEvent, boardReport, repositoryId, stage, verification } from "../src/contracts.ts";
import event from "./fixtures/event.json" with { type: "json" };
import report from "./fixtures/report.json" with { type: "json" };

test("連携仕様のイベント・継続報告とリポジトリIDを読み取れる", () => {
  assert.deepEqual(activityEvent.parse(event), event);
  assert.deepEqual(boardReport.parse(report), report);
  assert.equal(repositoryId.safeParse("repo_trial").success, true);
  assert.equal(repositoryId.safeParse(event.worktreeId).success, false);
});

test("応答終了には段階や合否を付けず、稼働に会話や別種のIDを混ぜない", () => {
  const stopped = { ...event, source: "codex", kind: "turn.stopped" };
  assert.deepEqual(activityEvent.parse(stopped), stopped);
  for (const extra of [
    { stage: "done" }, { verification: { status: "passed" } }, { prompt: "例" },
    { worktreeId: "task_1" }, { source: "git" }, { schemaVersion: 2 },
    { kind: "task.done" }, { observedAt: "2026-12-29T00:00:00+09:00" },
  ]) assert.equal(activityEvent.safeParse({ ...stopped, ...extra }).success, false);
});

test("新規と継続を分け、未指定の検証・ターンを補完しない", () => {
  const { taskId, verification, turnRef, ...body } = report;
  const created = { ...body, expectedRevision: 0, create: true };
  assert.deepEqual(boardReport.parse(created), created);
  assert.equal(boardReport.safeParse({ ...body, taskId, head: "a".repeat(64) }).success, true);
  for (const input of [
    body, { ...created, taskId }, { ...created, expectedRevision: 1 }, { ...report, expectedRevision: 0 },
    { ...report, expectedRevision: 1.5 }, { ...report, head: "abc123" }, { ...report, create: false },
    { ...report, stage: "on_hold", next: undefined }, { ...report, stage: "on_hold", next: " " },
  ]) assert.equal(boardReport.safeParse(input).success, false);
});

test("段階と検証は独立した列挙で不明値や余分な項目を拒否する", () => {
  assert.equal(stage.options.length, 12);
  assert.equal(verification.shape.status.options.length, 6);
  for (const extra of [
    { stage: "passed" }, { verification: { status: "done" } }, { status: "done" },
    { verification: { status: "failed", output: "生の出力" } }, { cwd: "/tmp" },
  ]) assert.equal(boardReport.safeParse({ ...report, ...extra }).success, false);
});

test("文字数は Unicode コードポイントで制限し、架空の秘密らしい値も拒否する", () => {
  const limit = { ...report, title: "📝".repeat(80), next: "次".repeat(400) };
  assert.deepEqual(boardReport.parse(limit), limit);
  for (const extra of [
    { title: limit.title + "あ" }, { next: limit.next + "あ" }, { title: "" }, { next: "token=example" },
    { requestId: "req_ghp_abcdefghijklmnop" }, { title: "https://test:demo@example.invalid" },
    { verification: { status: "partial", checked: "Bearer sample" } },
    { verification: { status: "failed", remaining: "あ".repeat(401) } },
  ]) assert.equal(boardReport.safeParse({ ...report, ...extra }).success, false);
});
