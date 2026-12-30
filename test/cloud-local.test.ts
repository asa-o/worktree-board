import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID, randomBytes } from "node:crypto";
import { dpapi, paths } from "../src/cloud/credentials.ts";
import { join } from "node:path";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { createLab } from "../src/probe/lab.ts";
import { boardVersion, openBoard } from "../src/git/database.ts";
import { localShare } from "../src/cloud/local.ts";
import { extract } from "../src/cloud/extract.ts";
import { samples } from "./board-fixture.ts";

test("C1 メモリ DB では接続も資格作成も行わない", () => {
  const s = localShare(":memory:", () => assert.fail(), () => assert.fail());
  assert.equal(s.api().enabled, false);
  s.close();
});
test("C1 選択した確定行だけを匿名化し、表示件名・秘密・パスは送らない", t => {
  const board = samples(t, true).list(false);
  const item = board.rows[0]!;
  item.snapshot.subject = "架空の件名";
  item.snapshot.branch = "secret=fake";
  const { rows, omitted } = extract(board, item.projectId, ["branch", "title"], () => randomUUID());
  const body = JSON.stringify(rows);
  assert.equal(rows.length, 26);
  assert.ok(omitted > 0);
  assert.doesNotMatch(body, /secret|架空|session_|wt_|repo_|task_|subject|path|turn_|\.git/);
  assert.equal(extract(board, "unselected", [], () => assert.fail()).rows.length, 0);
  item.snapshot.worktreeId = null;
  assert.equal(extract(board, item.projectId, [], () => randomUUID()).rows.length, 25);
  assert.equal(extract(board, item.projectId, [], () => randomUUID()).partial, true);
});
test("C1 回答待ちはローカルに残し、共有時は応答終了とまとめる", t => {
  const board = samples(t, true).confirmed();
  const item = board.rows.find(r => r.sessions.some(a => a.state === "awaiting_answer"))!;
  const waiting = item.sessions.find(a => a.state === "awaiting_answer")!;
  item.sessions.unshift({ ...waiting, state: "stopped", key: "other", at: "2026-12-28T00:00:00.000Z" });
  const { rows } = extract(board, item.projectId, [], () => randomUUID());
  assert.deepEqual(rows.flatMap(r => r.activity).filter(a => a.at === waiting.at), [
    { source: "claude", child: false, state: "stopped", at: waiting.at, count: 2 },
  ]);
  assert.equal(waiting.state, "awaiting_answer");
  waiting.state = "question_handled";
  const handled = extract(board, item.projectId, [], () => randomUUID()).rows;
  assert.deepEqual(handled.map(r => r.activity), rows.map(r => r.activity));
  assert.doesNotMatch(JSON.stringify(handled), /questionId|question_handled/);
});

test("C1 Codex の応答中の質問は共有先に処理中または待機だけを送る", t => {
  const board = samples(t, "questions").confirmed();
  for (const [title, state] of [["録音タイマーのずれを修正", "running"], ["旅程表の訪問日表示", "idle"]]) {
    const item = board.rows.find(r => r.progress?.task?.title === title)!;
    const { rows } = extract(board, item.projectId, [], () => randomUUID());
    assert.deepEqual(rows.flatMap(r => r.activity).filter(a => a.at === item.sessions[0]!.at), [
      { source: "codex", child: false, state, at: item.sessions[0]!.at, count: 1 },
    ]);
    assert.doesNotMatch(JSON.stringify(rows), /awaitingReply|awaiting_answer|questionId/);
  }
});

test("C1 操作待ちと対応済みを共有先では応答終了にまとめる", t => {
  const board = samples(t, "questions").confirmed();
  const item = board.rows.find(r => r.sessions[0]?.state === "awaiting_action")!;
  const session = item.sessions[0]!;
  for (const state of ["awaiting_action", "action_handled"] as const) {
    session.state = state;
    const { rows } = extract(board, item.projectId, [], () => randomUUID());
    assert.deepEqual(rows.flatMap(r => r.activity).filter(a => a.at === session.at), [
      { source: "codex", child: false, state: "stopped", at: session.at, count: 1 },
    ]);
    assert.doesNotMatch(JSON.stringify(rows), /awaiting_action|action_handled|questionId/);
  }
});

test("C3 Windows の現在のユーザーだけで復号する DPAPI 往復", { skip: process.platform !== "win32" }, () => {
  const input = randomBytes(32);
  const saved = dpapi(input, true);
  assert.ok(!saved.includes(input));
  assert.ok(dpapi(saved, false).equals(input));
});

test("C1・C3・C15 配置と再起動、接続先変更での送信停止、ローカル記録の維持", { skip: process.platform !== "win32" }, t => {
  const lab = createLab();
  const file = join(lab.data, "board.sqlite");
  const source = openBoard(file);
  t.after(() => { source.close(); lab.close(); });
  const service = samples(t, false, source);
  const project = service.confirmed().projects[0]!.id;
  const config = join(lab.data, "WorktreeBoard/firebase/production");
  mkdirSync(config, { recursive: true });
  const write = (projectId: string) => writeFileSync(join(config, "firebase-target.json"),
    JSON.stringify({ projectId, region: "asia-northeast1" }));
  write("fictional-board");
  const { state } = paths(file, lab.data);
  let connected = 0;
  let matches = false;
  const start = () => localShare(file, service.confirmed, (db, key) => {
    connected++;
    for (const name of ["sender.dpapi", "sync.sqlite"]) assert.ok(!readFileSync(join(state, name)).includes(key.secret));
    assert.equal(db.prepare("SELECT device FROM sender").get()!.device, key.deviceId);
    matches = true;
    return { close() {}, changed() {} };
  }, lab.data);
  const first = start();
  assert.equal(first.api({ kind: "preview", project, allow: [] }).preview?.rows.length, 26);
  const preview = first.api({ kind: "preview", project, allow: [], options: ["detail"] }).preview!;
  assert.deepEqual(preview.details?.map(r => r.placeId), preview.rows.map(r => r.placeId));
  assert.equal(connected, 0);
  assert.ok(!existsSync(state));
  const pending = first.api({ kind: "prepare", project, allow: [] }).pending!;
  assert.ok(matches && pending);
  assert.doesNotMatch(JSON.stringify(pending), /secret|repo_|wt_|session_|\.git/);
  first.close();
  // 旧設定に公開先を追加しても同じ送信資格と未完了の登録を復元する。
  writeFileSync(join(config, "firebase-target.json"),
    JSON.stringify({ projectId: "fictional-board", region: "asia-northeast1", boardDomain: "board.example.com" }));
  const second = start();
  assert.ok(second.api().pending?.deviceId === pending.deviceId);
  const slot = pending.slots[0]!.slotId;
  assert.throws(() => second.api({ kind: "sharing", on: true }));
  assert.equal(second.api({ kind: "start", slot }).bindings[0]!.status, "active");
  assert.throws(() => second.api({ kind: "sharing", on: "false" }));
  assert.equal(second.api({ kind: "sharing", on: false }).bindings[0]!.status, "paused");
  second.close();
  const third = start();
  assert.equal(third.api().bindings[0]!.status, "paused");
  const another = third.api({ kind: "prepare", project: service.confirmed().projects[1]!.id, allow: [] }).pending!.slots[0]!;
  assert.deepEqual(third.api({ kind: "start", slot: another.slotId }).bindings.map(b => b.status), ["paused", "paused"]);
  const resumed = third.api({ kind: "sharing", on: true }).bindings;
  assert.deepEqual(resumed.map(b => b.slot), [slot, another.slotId]);
  assert.deepEqual(resumed.map(b => b.status), ["active", "active"]);
  third.close();
  const fourth = start();
  assert.equal(fourth.api().bindings[0]!.status, "active");
  assert.equal(fourth.api({ kind: "stop", slot }).bindings[0]!.status, "retiring");
  fourth.close();
  write("another-fiction");
  const switched = start();
  assert.equal(switched.api().enabled, false);
  assert.equal(connected, 4);
  switched.close();
  assert.equal(service.confirmed().rows.length, 104);
  assert.equal(source.prepare("PRAGMA user_version").get()!.user_version, boardVersion);
  assert.equal(source.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
});
