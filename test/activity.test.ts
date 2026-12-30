import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { additions, handler } from "../src/activity/setup.ts";
import { asksForAction } from "../src/activity/action.ts";
import { permissionDelay } from "../src/activity/permission.ts";
import { receive } from "../src/activity/receive.ts";
import { activityEvent, type Source } from "../src/contracts.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { openBoard, sequence } from "../src/git/database.ts";
import { concern, initial, latest, primary, select } from "../src/ui/view.ts";
import { gitLab } from "./git-lab.ts";

const hook = join(import.meta.dirname, "../src/activity/hook.ts");
const products: Source[] = ["claude", "codex"];
const secret = "token=example-test-only";
const clock = Date.parse("2026-12-29T01:00:00.000Z");

async function prepare(t: TestContext, start = clock) {
  const lab = gitLab(t);
  const config = settings();
  config.save(lab.configs({}));
  const root = join(lab.data, "通知 試験");
  const folder = join(root, "inbox");
  let time = start;
  const service = boardService(lab.db, config, lab.run, { root, now: () => time });
  await service.rescan({});
  const id = service.list(false).rows.find(r => !r.snapshot.main)!.id;
  const detail = () => service.detail(id);
  const send = (source: Source, name: string, fields = {}) => receive(root, source, {
    hook_event_name: name, cwd: lab.cwd, session_id: "demo-session", ...fields,
  }, new Date(++time).toISOString());
  function advance(ms = 0) {
    time += ms;
    service.tick();
  }
  return { ...lab, config, root, folder, service, id, detail, send, advance };
}

for (const source of products) {
  test("A1 " + source + " 開始、承認、子、ツール、中断、再開、終了は稼働だけに反映する", async t => {
    const { service, send, advance, detail, id } = await prepare(t);
    const snapshot = detail().row.snapshot;
    const state = () => detail().row.sessions.find(s => !s.parent)?.state;
    const turn = source === "codex" ? { turn_id: "a" } : {};
    const notify = async (name: string, fields = {}) => {
      const result = await send(source, name, fields);
      assert.ok(result);
      advance();
      return result;
    };
    await notify("SessionStart");
    assert.equal(state(), "idle");
    const start = await notify("UserPromptSubmit", turn);
    assert.ok(start.turnRef);
    assert.equal(state(), "running");
    await notify("PermissionRequest", turn);
    assert.equal(state(), "running");
    advance(permissionDelay);
    assert.equal(state(), "permission");
    const active = select(service.list(false), { ...initial, source, category: "稼働中" });
    assert.deepEqual(active.counts.slice(0, 4), [1, 1, 1, 0]);
    assert.equal(active.rows[0]?.id, id);
    await notify("SessionStart");
    assert.equal(state(), "permission");
    const child = { ...turn, agent_id: "child-1" };
    await notify("SubagentStart", child);
    await notify("PostToolUse", child);
    await notify("SubagentStop", child);
    assert.equal(state(), "permission");
    assert.equal(detail().row.sessions.length, 2);
    assert.equal(detail().row.sessions.find(s => s.parent)?.state, "ended");
    await notify("SubagentStop");
    assert.equal(detail().activity[0]?.held, "role");
    assert.equal(state(), "permission");
    const used = await notify("PostToolUse", { ...turn, tool_use_id: "tool1", tool_response: secret });
    assert.equal(used.turnRef, start.turnRef);
    assert.equal(state(), "running");
    await notify("PostToolUse", { ...turn, tool_use_id: "tool2" });
    assert.equal(detail().activity[0]?.count, 2);
    if (source === "claude") {
      await notify("PostToolUseFailure");
      assert.equal(state(), "running");
    }
    await notify("Interrupt", turn);
    assert.equal(state(), "interrupted");
    const next = source === "codex" ? { turn_id: "b" } : {};
    assert.notEqual((await notify("UserPromptSubmit", next)).turnRef, start.turnRef);
    assert.equal(state(), "running");
    await notify("Stop", next);
    assert.equal(state(), "stopped");
    assert.equal(select(service.list(false), { ...initial, category: "稼働中" }).rows.length, 0);
    await notify("SessionEnd");
    assert.equal(state(), "ended");
    assert.deepEqual(detail().row.snapshot, snapshot);
    assert.doesNotMatch(JSON.stringify(detail()), /"stage"|"verification"|demo-session|example-test-only/);
  });

  test("A2 " + source + " 通知の再送・逆順・過去の終了と同じ場所の別セッションを分離する", async t => {
    const { folder, service, send, advance, detail, db } = await prepare(t);
    const native = (n: number) => source === "codex" ? { turn_id: "turn" + n } : {};
    await send(source, "UserPromptSubmit", native(1));
    const stop = await send(source, "Stop", native(1));
    assert.ok(stop);
    const stopFile = readdirSync(folder).find(file => readFileSync(join(folder, file), "utf8").includes(stop.eventId))!;
    renameSync(join(folder, stopFile), join(folder, "遅延.tmp"));
    await send(source, "UserPromptSubmit", native(2));
    await send(source, "UserPromptSubmit", { ...native(2), session_id: "other" });
    advance();
    renameSync(join(folder, "遅延.tmp"), join(folder, stopFile));
    advance();
    assert.equal(detail().row.sessions.length, 2);
    assert.ok(detail().row.sessions.every(s => s.state === "running"));
    assert.equal(detail().activity.find(e => e.kind === "turn.stopped")?.held, "order");
    const tool = { ...native(2), tool_use_id: "tool-used-only-once" };
    await send(source, "PostToolUse", tool);
    await send(source, "PostToolUse", tool);
    await send(source, "UserPromptSubmit", native(3));
    await send(source, "Stop", native(2));
    advance();
    assert.equal(db.prepare("SELECT count(*) n FROM events WHERE kind='tool.used'").get()!.n, 1);
    assert.equal(detail().activity[0]?.held, "turn");
    assert.ok(detail().row.sessions.every(s => s.state === "running"));
    await send(source, "Stop", { ...native(2), session_id: "other" });
    advance();
    assert.deepEqual(detail().row.sessions.map(s => s.state), ["stopped", "running"]);
    assert.equal(select(service.list(false), { ...initial, category: "稼働中" }).rows.length, 1);
    assert.equal(readdirSync(folder).length, 0);
  });

  test("A3 " + source + " 停止中も保存し、トランザクション中断と確定後の再送から復旧する", async t => {
    const lab = gitLab(t);
    const config = settings();
    config.save(lab.configs({}));
    const file = join(lab.data, "履歴.sqlite");
    const root = file + ".hooks";
    const folder = join(root, "inbox");
    const db = openBoard(file);
    try { await boardService(db, config, lab.run, { root }).rescan({}); }
    finally { db.close(); }
    const payload = { session_id: secret, cwd: lab.cwd, turn_id: secret,
      prompt: secret, last_assistant_message: secret, tool_input: { command: secret } };
    const invoke = (name: string) => {
      const result = spawnSync(process.execPath, [hook, source, root], {
        cwd: lab.cwd, env: lab.env, windowsHide: true, timeout: 5000, encoding: "utf8",
        input: JSON.stringify({ ...payload, hook_event_name: name }),
      });
      assert.equal(result.status, 0);
      assert.equal(result.stderr, "");
      if (name === "UserPromptSubmit" && result.stdout) {
        const output = JSON.parse(result.stdout);
        assert.equal(output.hookSpecificOutput.hookEventName, name);
        assert.match(output.hookSpecificOutput.additionalContext, /board_context.*turnRef=turn_[a-f0-9]{64}.*board_report/);
        assert.match(output.hookSpecificOutput.additionalContext, /主作業.*taskId.*expectedRevision/);
        assert.doesNotMatch(result.stdout, /example-test-only|配下|permissionDecision|continue/);
      } else assert.equal(result.stdout, "");
      return result.stdout;
    };
    const guide = invoke("UserPromptSubmit");
    const names = readdirSync(folder);
    assert.equal(names.length, 1);
    const stored = readFileSync(join(folder, names[0]!), "utf8");
    assert.ok(!stored.includes(secret) && !stored.includes("配下"));
    const saved = activityEvent.parse(JSON.parse(stored));
    assert.equal(saved.kind, "turn.started");
    assert.ok(guide.includes(saved.turnRef!));
    const interrupted = openBoard(file);
    try {
      interrupted.exec("CREATE TEMP TRIGGER stop BEFORE INSERT ON bindings BEGIN SELECT RAISE(ABORT,'試験中断'); END");
      const first = boardService(interrupted, config, lab.run, { root });
      first.tick();
      assert.equal(first.diagnostics().reception.failure, "database");
      assert.equal(interrupted.prepare("SELECT count(*) n FROM events").get()!.n, 0);
      assert.deepEqual(readdirSync(folder), names);
    } finally { interrupted.close(); }
    const resumed = openBoard(file);
    try {
      const service = boardService(resumed, config, lab.run, { root });
      service.tick();
      assert.equal(service.detail(saved.worktreeId).row.sessions[0]?.state, "running");
      assert.deepEqual(readdirSync(folder), []);
      const revision = service.diagnostics().sequence;
      writeFileSync(join(folder, "再送.ready"), stored);
      writeFileSync(join(folder, "途中.tmp"), "未完成");
      service.tick();
      assert.equal(service.diagnostics().sequence, revision);
      assert.equal(resumed.prepare("SELECT count(*) n FROM events").get()!.n, 1);
      assert.deepEqual(readdirSync(folder), ["途中.tmp"]);
      renameSync(folder, folder + "-off");
      writeFileSync(folder, "");
      for (const kind of ["UserPromptSubmit", "PermissionRequest", "Stop"]) assert.equal(invoke(kind), "");
      renameSync(folder, folder + "-file");
      renameSync(folder + "-off", folder);
      service.tick();
      assert.equal(service.diagnostics().reception.sources[source].error?.issue, "write");
      assert.ok(!JSON.stringify(service.diagnostics()).includes(secret));
    } finally { resumed.close(); }
  });
}

for (const source of products) {
  test("A1 " + source + " 短い承認照会を表示せず、処理を挟んだ次の承認待ちは改めて10秒数える", async t => {
    const { send, service, advance, detail } = await prepare(t);
    const turn = source === "codex" ? { turn_id: "approval" } : {};
    const row = () => detail().row;
    const check = (waiting: boolean) => {
      assert.equal(row().sessions[0]!.state, waiting ? "permission" : "running");
      assert.equal(concern(row())[0], waiting ? 2 : 5);
      assert.deepEqual(select(service.list(false), { ...initial, source }).counts.slice(0, 3), [1, +waiting, 1]);
      assert.equal(select(service.list(false), { ...initial, query: "承認要求" }).rows.length, +waiting);
    };
    await send(source, "UserPromptSubmit", turn);
    await send(source, "PermissionRequest", { ...turn, permission_mode: "default" });
    advance(1500);
    check(false);
    await send(source, "PostToolUse", turn);
    advance();
    check(false);
    assert.equal(detail().activity[1]?.kind, "permission.requested");
    const start = await send(source, "PermissionRequest", turn);
    advance(permissionDelay - 1000);
    check(false);
    await send(source, "PermissionRequest", turn);
    await send(source, "SessionStart");
    advance();
    check(false);
    const latest = row().sessions[0]!.at;
    advance(1000);
    check(true);
    assert.equal(row().sessions[0]!.at, latest);
    assert.ok(Date.parse(latest) - Date.parse(start!.observedAt) < permissionDelay);
    await send(source, "PermissionRequest", turn);
    advance();
    check(true);
    await send(source, "PostToolUse", turn);
    advance();
    check(false);
    await send(source, "PermissionRequest", turn);
    await send(source, "Stop", turn);
    advance(permissionDelay);
    assert.equal(row().sessions[0]!.state, "stopped");
    await service.close();
  });
}

test("A1 Codex の操作依頼を案内、引用、任意の提案、完了報告から区別する", () => {
  for (const message of [
    "確認画面を開きました。ログイン作業を行ってください。",
    "内蔵ブラウザで **ログイン** してください。完了後はこちらで再開します。",
    "ブラウザでサインインをお願いします。", "認証を完了してください。",
    "端末で本人確認を承認してください。", "「次へ」ボタンを押してください。",
    "ログインが完了したら「完了」とお知らせください。",
    "Please sign in using the browser. Let me know when you're done.",
  ]) assert.equal(asksForAction(message), true, message);
  for (const message of [
    undefined, 42, "ログインしました。確認してください。", "どちらにしますか？",
    "ログインしてください。\n認証が完了しました。", "必要であればサインインしてください。",
    "画面の文言は「ログインしてください」です。", "> ブラウザでサインインしてください。",
    "\`\`\`\nログインしてください。\n\`\`\`", "確認画面を開きました。", "ログインの実装を完了しました。",
    "テストの結果を確認してください。", "If needed, please sign in again.",
  ]) assert.equal(asksForAction(message), false, String(message));
});

test("A1 Codex の操作待ちは同じ親の終了だけで判定し、手動解除・取り消し・再開を分ける", async t => {
  const { id, db, service, send, advance, detail, folder } = await prepare(t);
  const turn = { turn_id: "sample" };
  const action = { ...turn, last_assistant_message: secret + "。開いた画面でサインインしてください。" };
  const current = () => detail().row.sessions.find(s => !s.parent)!;
  await send("codex", "UserPromptSubmit", turn);
  assert.equal((await send("codex", "Stop", { ...action, turn_id: "other" }))?.kind, "turn.stopped");
  assert.equal((await send("codex", "Stop", { ...action, agent_id: "child" }))?.kind, "turn.stopped");
  assert.equal((await send("codex", "Stop", action))?.kind, "turn.action");
  for (const name of readdirSync(folder)) {
    assert.doesNotMatch(readFileSync(join(folder, name), "utf8"), /example-test-only|サインイン/);
  }
  advance();
  assert.equal(current().state, "awaiting_action");
  assert.equal(current().missingReport, true);
  assert.equal(service.diagnostics().reception.sources.codex.missingReports, 1);
  assert.deepEqual(concern(detail().row), [2, "Codex で必要な操作を確認"]);
  const find = () => select(service.list(false), { ...initial, query: "操作待ち" });
  assert.deepEqual(find().counts.slice(0, 3), [1, 1, 0]);
  const { questionId, at } = current();
  assert.ok(questionId);
  await send("codex", "PostToolUse", turn);
  advance(600000);
  assert.equal(current().state, "awaiting_action");
  assert.equal(detail().activity[0]?.held, "closed");
  await send("codex", "SessionEnd");
  advance();
  assert.equal(current().state, "awaiting_action");
  assert.equal(current().questionId, questionId);
  assert.ok(db.prepare("SELECT ended_at FROM bindings WHERE parent_key IS NULL").get()?.ended_at);
  service.changeQuestion(id, { questionId, handled: true });
  assert.equal(current().state, "action_handled");
  assert.equal(current().missingReport, true);
  assert.equal(find().rows.length, 0);
  service.changeQuestion(id, { questionId, handled: false });
  assert.equal(current().state, "awaiting_action");
  assert.equal(current().at, at);
  await send("codex", "SessionStart");
  advance();
  assert.equal(current().state, "awaiting_action");
  await send("codex", "UserPromptSubmit", { turn_id: "next" });
  advance();
  assert.equal(current().state, "running");
  assert.equal(current().questionId, undefined);
  assert.throws(() => service.changeQuestion(id, { questionId, handled: true }));
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM events").all()), /example-test-only|サインイン/);
  await service.close();
});

test("A1 Codex の非同期質問は作業と併記し、同じターンの入力で質問だけを解除する", async t => {
  const { service, send, advance, detail, folder, db, root } = await prepare(t);
  const turn = { turn_id: "turn-one" };
  const ask = { ...turn, tool_name: "request_user_input_async", tool_use_id: "private-call",
    tool_input: { questions: [{ title: secret }] }, tool_response: secret };
  const start = await send("codex", "UserPromptSubmit", turn);
  assert.equal(await send("codex", "PreToolUse", ask), undefined);
  const question = await send("codex", "PostToolUse", ask);
  assert.equal(question?.kind, "question.asked");
  await send("codex", "PostToolUse", ask);
  for (const dir of [folder, join(root, "cursors")]) {
    for (const name of readdirSync(dir)) {
      assert.doesNotMatch(readFileSync(join(dir, name), "utf8"), /example-test-only|private-call|request_user_input|turn-one/);
    }
  }
  advance();
  const current = () => detail().row.sessions[0]!;
  assert.equal(detail().row.sessions.length, 1);
  assert.equal(current().state, "running");
  assert.equal(current().awaitingReply, true);
  assert.equal(current().questionId, undefined);
  assert.deepEqual(concern(detail().row), [2, "Codex の質問を確認"]);
  const search = () => select(service.list(false), { ...initial, query: "Codex 処理中 回答待ち" });
  assert.deepEqual(search().counts.slice(0, 3), [1, 1, 1]);
  await send("codex", "PermissionRequest", turn);
  advance();
  assert.equal(current().state, "running");
  assert.equal(current().awaitingReply, true);
  advance(permissionDelay);
  assert.equal(current().state, "permission");
  assert.equal(current().awaitingReply, true);
  await send("codex", "PostToolUse", { ...turn, tool_name: "exec_command", tool_use_id: "other" });
  await send("codex", "SessionStart");
  advance();
  assert.equal(search().rows.length, 1);
  advance(600000);
  assert.equal(current().state, "awaiting_answer");
  assert.equal(search().rows.length, 0);
  await send("codex", "PostToolUse", { ...turn, tool_use_id: "again" });
  advance();
  assert.equal(search().rows.length, 1);
  const reply = await send("codex", "UserPromptSubmit", { ...turn, prompt: secret });
  assert.equal(reply?.turnRef, start?.turnRef);
  assert.equal(reply?.kind, "question.resolved");
  advance();
  assert.equal(search().rows.length, 0);
  assert.equal(current().state, "running");
  assert.equal(current().awaitingReply, undefined);
  // 解除後に遅れて同じツール通知が届いても、応答終了時に質問を復活させない。
  await send("codex", "PostToolUse", ask);
  assert.equal((await send("codex", "Stop", turn))?.kind, "turn.stopped");
  advance();
  assert.equal(current().state, "stopped");
  assert.deepEqual(detail().activity.map(e => e.kind).filter(k => k.startsWith("question.")),
    ["question.resolved", "question.asked"]);
  assert.doesNotMatch(JSON.stringify(db.prepare("SELECT * FROM events").all()), /example-test-only|private-call|turn-one/);
  await service.close();
});

test("A1 Codex の同期質問は回答待ちだけを示し、対応するツールの終了で再開する", async t => {
  const { service, send, advance, detail } = await prepare(t);
  const turn = { turn_id: "turn-one" };
  const ask = { ...turn, tool_name: "request_user_input", tool_use_id: "one" };
  const current = () => detail().row.sessions[0]!;
  await send("codex", "UserPromptSubmit", turn);
  assert.equal(await send("claude", "PreToolUse", ask), undefined);
  assert.equal(await send("codex", "PreToolUse", { ...ask, agent_id: "child" }), undefined);
  assert.equal(await send("codex", "PreToolUse", { ...ask, tool_name: "exec_command" }), undefined);
  assert.equal((await send("codex", "PreToolUse", ask))?.kind, "question.waiting");
  await send("codex", "PostToolUse", { ...ask, tool_use_id: "other" });
  advance();
  assert.equal(current().state, "awaiting_answer");
  assert.equal(current().questionId, undefined);
  assert.deepEqual(select(service.list(false), { ...initial, query: "回答待ち" }).counts.slice(0, 3), [1, 1, 0]);
  assert.equal((await send("codex", "PostToolUse", ask))?.kind, "question.resolved");
  advance();
  assert.equal(current().state, "running");
  assert.equal(current().awaitingReply, undefined);
  await send("codex", "PreToolUse", { ...ask, tool_use_id: "two" });
  await send("codex", "Interrupt", turn);
  advance();
  assert.equal(current().state, "interrupted");
  assert.equal(current().awaitingReply, undefined);
  await service.close();
});

test("A2 Codex の未返信の質問は停止後だけ対応済みにでき、次の依頼や古い通知と混同しない", async t => {
  const { service, send, advance, detail, id } = await prepare(t);
  const ask = { turn_id: "a", tool_name: "request_user_input_async", tool_use_id: "async" };
  const current = () => detail().row.sessions[0]!;
  await send("codex", "UserPromptSubmit", { turn_id: "a" });
  await send("codex", "PostToolUse", ask);
  await send("codex", "Stop", { turn_id: "old" });
  await send("codex", "Stop", { turn_id: "a" });
  advance();
  assert.equal(current().state, "awaiting_answer");
  assert.equal(current().missingReport, true);
  const questionId = current().questionId;
  assert.ok(questionId);
  service.changeQuestion(id, { questionId, handled: true });
  assert.equal(current().state, "question_handled");
  service.changeQuestion(id, { questionId, handled: false });
  assert.equal(current().state, "awaiting_answer");
  await send("codex", "UserPromptSubmit", { turn_id: "b" });
  await send("codex", "PostToolUse", { ...ask, tool_use_id: "late" });
  await send("codex", "PostToolUse", { ...ask, turn_id: "b", tool_name: "send_message_to_user_async", tool_use_id: "info" });
  advance();
  assert.equal(current().state, "running");
  assert.equal(current().awaitingReply, undefined);
  assert.throws(() => service.changeQuestion(id, { questionId, handled: true }));
  await send("codex", "Stop", { turn_id: "b" });
  advance();
  assert.equal(current().state, "stopped");
  await service.close();
});

test("A1 Claude の質問は回答待ちとし、本文を残さず、報告漏れと次の依頼を独立して扱う", async t => {
  const { service, root, folder, db, send, advance, detail, id } = await prepare(t);
  const first = await send("claude", "UserPromptSubmit");
  const question = await send("claude", "Stop", { last_assistant_message: secret + " の表示はどちらにしますか？" });
  assert.equal(question?.kind, "turn.question");
  assert.equal(question.turnRef, first?.turnRef);
  for (const path of [folder, join(root, "cursors")]) {
    for (const file of readdirSync(path)) assert.doesNotMatch(readFileSync(join(path, file), "utf8"), /example-test-only|どちら/);
  }
  advance();
  const row = detail().row;
  assert.equal(primary(row.sessions)?.state, "awaiting_answer");
  assert.equal(primary(row.sessions)?.missingReport, true);
  assert.equal(service.diagnostics().reception.sources.claude.missingReports, 1);
  assert.equal(latest(row), question.observedAt);
  assert.deepEqual(concern(row), [2, "Claude の質問を確認"]);
  const waiting = select(service.list(false), { ...initial, query: "回答待ち" });
  assert.equal(waiting.rows[0]?.id, id);
  assert.deepEqual(waiting.counts.slice(0, 3), [1, 1, 0]);
  assert.doesNotMatch(JSON.stringify([detail(), db.prepare("SELECT * FROM events").all()]),
    /example-test-only|どちら|"stage"|"verification"/);
  await send("claude", "PostToolUse");
  advance(600_000);
  await service.idle();
  assert.equal(detail().activity[0]?.held, "closed");
  assert.equal(primary(detail().row.sessions)?.state, "awaiting_answer");
  const next = await send("claude", "UserPromptSubmit");
  advance();
  assert.notEqual(next?.turnRef, first?.turnRef);
  assert.equal(primary(detail().row.sessions)?.state, "running");
  assert.equal(select(service.list(false), { ...initial, query: "回答待ち" }).rows.length, 0);
  await send("claude", "Stop", { last_assistant_message: "変更しました。" });
  advance();
  assert.equal(primary(detail().row.sessions)?.state, "stopped");
  await service.close();
});

test("A2 回答待ちの対応と取り消しはその質問だけに効き、古い画面から次の質問を消せない", async t => {
  const { service, id, send, advance, detail } = await prepare(t);
  async function ask(session_id: string) {
    await send("claude", "UserPromptSubmit", { session_id });
    const question = await send("claude", "Stop", { session_id, last_assistant_message: "アーカイブしますか？" });
    advance();
    const questionId = detail().row.sessions[0]!.questionId!;
    assert.match(questionId, /^[a-f0-9]{64}$/);
    assert.ok(!JSON.stringify(detail()).includes(question!.turnRef!));
    return questionId;
  }
  const a = await ask("first"), b = await ask("second");
  const before = detail();
  const at = latest(before.row);
  const other = service.list(false).rows.find(r => r.id !== id)!.id;
  const handle = { questionId: b, handled: true };
  const undo = { questionId: b, handled: false };
  assert.throws(() => service.changeQuestion(other, handle), { status: 409 });
  assert.throws(() => service.changeQuestion(id, { ...handle, handled: "yes" }));
  service.changeQuestion(id, handle);
  assert.deepEqual(detail().row.sessions.map(s => s.state), ["question_handled", "awaiting_answer"]);
  assert.equal(primary(detail().row.sessions)?.questionId, a);
  const sequence = detail().sequence;
  service.changeQuestion(id, handle);
  assert.equal(detail().sequence, sequence);
  service.changeQuestion(id, { questionId: a, handled: true });
  assert.equal(select(service.list(false), { ...initial, query: "回答待ち" }).rows.length, 0);
  assert.equal(latest(detail().row), at);
  assert.deepEqual(detail().activity, before.activity);
  assert.equal(detail().row.sessions[0]!.missingReport, true);
  assert.equal(service.diagnostics().reception.sources.claude.missingReports, 2);
  service.changeQuestion(id, undo);
  assert.equal(primary(detail().row.sessions)?.state, "awaiting_answer");
  service.changeQuestion(id, handle);
  await send("claude", "PostToolUse", { session_id: "second" });
  advance();
  assert.equal(detail().activity[0]?.held, "closed");
  assert.equal(detail().row.sessions[0]!.state, "question_handled");
  const next = await ask("second");
  assert.notEqual(next, b);
  assert.throws(() => service.changeQuestion(id, handle), { status: 409 });
  assert.throws(() => service.changeQuestion(id, undo), { status: 409 });
  assert.equal(primary(detail().row.sessions)?.state, "awaiting_answer");
  await service.configure(detail().row.projectId, { monitoring: false });
  assert.throws(() => service.changeQuestion(id, { questionId: next, handled: true }), { status: 409 });
  await service.close();
});

test("A3 対応済みを再走査と再起動の後も保持し、通知履歴の整理後も取り消せる", async t => {
  const { data, run, configs, linked } = gitLab(t);
  const file = join(data, "board.sqlite"), root = file + ".hooks";
  const config = settings();
  config.save(configs({}));
  let db = openBoard(file);
  let service = boardService(db, config, run, { root });
  try {
    await service.rescan({});
    const input = { session_id: "example", cwd: linked };
    await receive(root, "claude", { ...input, hook_event_name: "UserPromptSubmit" });
    const event = await receive(root, "claude", { ...input, hook_event_name: "Stop", last_assistant_message: "終了しますか？" });
    service.tick();
    const id = event!.worktreeId;
    const current = () => service.detail(id).row.sessions[0]!;
    const questionId = current().questionId!;
    service.changeQuestion(id, { questionId, handled: true });
    await service.rescan({});
    assert.equal(current().state, "question_handled");
    await service.close();
    db.close();
    db = openBoard(file);
    db.exec("DELETE FROM events");
    service = boardService(db, config, run, { root });
    assert.equal(current().state, "question_handled");
    service.changeQuestion(id, { questionId, handled: false });
    assert.equal(current().state, "awaiting_answer");
    await receive(root, "claude", { ...input, hook_event_name: "SessionEnd" });
    service.tick();
    assert.equal(current().state, "ended");
    assert.equal(current().questionId, undefined);
    assert.throws(() => service.changeQuestion(id, { questionId, handled: true }), { status: 409 });
  } finally { await service.close(); db.close(); }
});

test("A2 末尾の質問と選択肢を識別し、途中の問いや引用、別製品、子、古い終了では回答待ちにしない", async t => {
  const { send, advance, detail, service } = await prepare(t);
  for (const [text, expected] of [
    ["**この案で進めますか？**  \n", true], ["Which one?", true], ["どちらにしますか。", true],
    ["希望の形式を教えてください。", true], ["どれにしますか？\n\n1. 旅行\n2. 読書", true],
    ["ご回答をお待ちしています。", true], ["不明点があればお知らせください。", false],
    [undefined, false], [42, false], ["質問ですか？\n解決しました。", false],
    ["> 進めますか？", false], ["「進めますか？」", false], ["ご確認ください。", false],
  ] as const) {
    await send("claude", "UserPromptSubmit");
    const event = await send("claude", "Stop", { last_assistant_message: text });
    assert.equal(event?.kind, expected ? "turn.question" : "turn.stopped");
  }
  const question = { last_assistant_message: "このまま進めますか？" };
  assert.equal((await send("codex", "Stop", { ...question, turn_id: "c" }))?.kind, "turn.stopped");
  assert.equal((await send("claude", "Stop", { ...question, agent_id: "child", turn_id: "d" }))?.kind, "turn.stopped");
  await send("claude", "UserPromptSubmit", { turn_id: "current" });
  await send("claude", "Stop", { ...question, turn_id: "previous" });
  advance();
  assert.equal(detail().activity[0]?.held, "turn");
  assert.equal(primary(detail().row.sessions)?.state, "running");
  await send("claude", "Stop", { ...question, turn_id: "current" });
  advance();
  assert.equal(primary(detail().row.sessions)?.state, "awaiting_answer");
  await send("claude", "SessionEnd");
  advance();
  assert.equal(primary(detail().row.sessions)?.state, "ended");
  await service.close();
});

test("A1 10分の更新途絶と復帰・別の作業場所への移動を独立して扱う", async t => {
  const { service, detail, send, advance, main } = await prepare(t);
  await send("codex", "UserPromptSubmit", { turn_id: "t1" });
  advance();
  advance(600000);
  assert.equal(detail().row.sessions[0]?.state, "stale");
  assert.equal(select(service.list(false), { ...initial, category: "稼働中" }).rows.length, 0);
  await service.idle();
  await send("codex", "PostToolUse", { turn_id: "t1" });
  advance();
  assert.equal(detail().row.sessions[0]?.state, "running");
  await send("codex", "UserPromptSubmit", { turn_id: "t2", cwd: main });
  await send("codex", "Stop", { turn_id: "t1" });
  advance();
  assert.equal(detail().row.sessions[0]?.state, "moved");
  assert.equal(detail().activity[0]?.held, "place");
  assert.equal(service.list(false).rows.find(r => r.snapshot.main)?.sessions[0]?.state, "running");
});

test("G4 初回から取得できない登録は別の場所の優先走査でも一覧と警告に残る", async t => {
  const { service, main, git, data, send, advance } = await prepare(t);
  const extra = join(data, "未確認");
  const away = join(data, "退避");
  git(main, "worktree", "add", "-q", "--detach", extra);
  renameSync(extra, away);
  await service.rescan({});
  const unavailable = service.list(false).rows.find(r => r.snapshot.path === extra)!;
  assert.equal(unavailable.snapshot.worktreeId, null);
  await send("codex", "UserPromptSubmit", { turn_id: "probe" });
  advance();
  advance(501);
  await service.idle();
  assert.equal(service.list(false).rows.length, 3);
  assert.equal(service.diagnostics().partial, true);
  assert.deepEqual(service.detail(unavailable.id).row.snapshot, unavailable.snapshot);
  renameSync(away, extra);
  await service.rescan({});
  assert.equal(service.list(false).rows.length, 3);
  assert.equal(service.diagnostics().partial, false);
  assert.ok(service.list(false).rows.find(r => r.snapshot.path === extra)?.snapshot.worktreeId);
});

test("A2 Claude のターンIDなしの開始が重なっても次の応答以降は正常に終了する", async t => {
  const { send, advance, detail } = await prepare(t);
  await send("claude", "UserPromptSubmit");
  await send("claude", "UserPromptSubmit");
  assert.equal((await send("claude", "Stop"))?.uncertain, "turn");
  advance();
  assert.equal(detail().row.sessions[0]?.state, "running");
  assert.equal(detail().activity[0]?.held, "turn");
  for (let i = 0; i < 2; i++) {
    const start = await send("claude", "UserPromptSubmit");
    const stop = await send("claude", "Stop");
    assert.ok(start?.turnRef);
    assert.equal(stop?.turnRef, start.turnRef);
    advance();
    assert.equal(detail().row.sessions[0]?.state, "stopped");
    assert.equal(detail().row.sessions[0]?.missingReport, true);
  }
});

test("A2 同じセッションの別プロセスからの同時受信を排他し、500msで対象だけを走査する", async t => {
  // 子プロセスのフックは実時刻で通知するため、集約側の試験時計も同じ時刻から始める。
  const { service, db, env, root, folder, cwd, linked, main, detail, advance } = await prepare(t, Date.now());
  const before = service.list(false).rows.find(r => r.snapshot.main)?.snapshot.observedAt;
  writeFileSync(join(linked, "追加"), "試験");
  writeFileSync(join(main, "対象外"), "試験");
  await Promise.all(Array.from({ length: 6 }, async (_, i) => {
    const child = spawn(process.execPath, [hook, "codex", root], { env, cwd, windowsHide: true });
    child.stdin.end(JSON.stringify({ hook_event_name: "PostToolUse", cwd, session_id: "a", turn_id: "b", tool_use_id: String(i) }));
    const code = await new Promise<number | null>(resolve => child.once("close", resolve));
    assert.equal(code, 0);
  }));
  assert.equal(readdirSync(folder).length, 6);
  const ordinals = readdirSync(folder).map(name => JSON.parse(readFileSync(join(folder, name), "utf8")).ordinal);
  assert.deepEqual(ordinals.sort(), [1, 2, 3, 4, 5, 6]);
  advance();
  advance(499);
  assert.equal(sequence(db), 1);
  advance(1);
  await service.idle();
  assert.equal(sequence(db), 2);
  assert.equal(detail().row.snapshot.changes?.untracked, 1);
  assert.equal(service.list(false).rows.find(r => r.snapshot.main)?.snapshot.observedAt, before);
});

test("対象外・入れ子・未登録・未知・上限超過・不正な受信ファイルを取り込まない", async t => {
  const { service, main, linked, cwd, root, folder, env, advance, detail, send } = await prepare(t);
  const nested = join(cwd, "入れ子");
  const sibling = linked + "別";
  mkdirSync(join(nested, ".git"), { recursive: true });
  mkdirSync(sibling);
  for (const value of [nested, sibling, root, "相対", ""]) {
    assert.equal(await send("claude", "SessionStart", { cwd: value }), undefined);
  }
  writeFileSync(join(sibling, ".git"), "gitdir: " + join(main, ".git"));
  assert.equal(await send("claude", "SessionStart", { cwd: sibling }), undefined);
  for (const input of ["{", null, { hook_event_name: "SessionStart", cwd, session_id: "s", prompt: "x".repeat(1024 * 1024) }]) {
    const result = spawnSync(process.execPath, [hook, "claude", root], { env, cwd, windowsHide: true,
      input: JSON.stringify(input), timeout: 5000, encoding: "utf8" });
    assert.equal(result.status, 0);
    assert.equal(result.stdout + result.stderr, "");
  }
  assert.equal(await send("codex", "WorktreeCreate"), undefined);
  assert.equal(await send("codex", "Stop", { session_id: undefined }), undefined);
  assert.deepEqual(readdirSync(folder), []);
  writeFileSync(join(folder, "古い.ready"), "{");
  writeFileSync(join(folder, "長い.ready"), "a".repeat(4097));
  const event = await send("codex", "SessionStart");
  writeFileSync(join(folder, "不正.ready"), JSON.stringify({ ...event, eventId: "evt_extra", prompt: secret }));
  advance();
  assert.equal(service.diagnostics().reception.invalid, 3);
  assert.equal(detail().activity.length, 1);
  await service.configure(detail().row.projectId, { monitoring: false });
  assert.equal(await send("codex", "SessionStart"), undefined);
  assert.deepEqual(readdirSync(folder), []);
});

test("実体パスで最も近い作業場所を選び、登録先から外の Git へのリンクは観測しない", async t => {
  const { linked, cwd, data, send, id, folder } = await prepare(t);
  const outside = join(cwd, "外部");
  const inside = join(data, "追加作業へ");
  try {
    symlinkSync(data, outside, process.platform === "win32" ? "junction" : "dir");
    symlinkSync(linked, inside, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("この環境では試験用リンクを作成できません");
  }
  assert.equal(await send("codex", "SessionStart", { cwd: outside }), undefined);
  assert.deepEqual(readdirSync(folder), []);
  assert.equal((await send("codex", "SessionStart", { cwd: inside }))?.worktreeId, id);
});

test("受信箱の消失から定期監視を再開し、同じIDの両製品を別々に扱う", async t => {
  const { folder, service, send, detail } = await prepare(t);
  renameSync(folder, folder + "-off");
  assert.equal(await send("claude", "Stop"), undefined);
  service.watch();
  try {
    await t.waitFor(() => assert.equal(service.diagnostics().reception.failure, null), { timeout: 3000 });
    assert.equal(service.diagnostics().reception.sources.claude.error?.issue, "write");
    await Promise.all(products.map(source => send(source, "UserPromptSubmit", { turn_id: "same" })));
    await t.waitFor(() => assert.equal(detail().row.sessions.length, 2), { timeout: 3000 });
    assert.equal(new Set(detail().row.sessions.map(s => s.key)).size, 2);
    const current = select(service.list(false), { ...initial, category: "要確認" });
    assert.equal(current.rows.length, 1);
    assert.equal(current.counts[2], 1);
  } finally { await service.close(); }
});

test("活動中は15秒で再取得し、30秒で新設を検出して5分で全体を走査する", async t => {
  const { service, advance, send, git, main, linked, data, db, detail } = await prepare(t);
  await send("claude", "UserPromptSubmit");
  advance();
  advance(500);
  await service.idle();
  writeFileSync(join(linked, "編集"), "試験");
  advance(14500);
  await service.idle();
  assert.equal(detail().row.snapshot.changes?.untracked, 1);
  await send("claude", "SessionEnd");
  advance();
  git(main, "worktree", "add", "-q", "-b", "timer", join(data, "定期取得"));
  advance(15000);
  await t.waitFor(() => assert.equal(service.list(false).rows.length, 3), { timeout: 15000 });
  const count = sequence(db);
  advance(270000);
  await service.idle();
  assert.equal(sequence(db), count + 1);
});

test("登録済みの共通 Git に追加された直後は仮名で保留し、走査後に一致した世代にだけ反映する", async t => {
  const { main, git, root, folder, send, service, advance } = await prepare(t);
  const path = join(root, "..", "..", "新しい 作業");
  git(main, "worktree", "add", "-q", "-b", "new", path);
  const result = await send("claude", "UserPromptSubmit", { cwd: path });
  assert.ok(result?.pendingRepository);
  assert.ok(!JSON.stringify(result).includes("新しい"));
  advance();
  assert.equal(service.diagnostics().reception.pending, 1);
  await service.idle();
  advance();
  assert.deepEqual(readdirSync(folder), []);
  const row = service.list(false).rows.find(row => row.snapshot.branch === "new")!;
  assert.equal(row.sessions[0]?.state, "running");
  assert.notEqual(row.id, result.worktreeId);
});

test("導入は受信済みの種類だけを追記する差分で、既存のコマンドや権限を表示・変更しない", t => {
  const { data } = gitLab(t);
  for (const source of products) {
    const root = join(data, "保存 先");
    const definition = handler(source, root);
    const previous = {
      permissions: { allow: [secret] }, disableAllHooks: true, hooks: {
        SessionStart: [{ matcher: "resume", hooks: [{ type: "command", command: secret }] }],
        Stop: [{ hooks: [definition] }],
        SessionEnd: [{ hooks: [handler(source, data)] }],
      },
    };
    const snapshot = structuredClone(previous);
    const diff = additions(source, root, previous);
    assert.deepEqual(previous, snapshot);
    assert.equal(diff.disabled, true);
    assert.deepEqual(diff.present, ["Stop"]);
    assert.deepEqual(diff.review, ["SessionEnd"]);
    assert.deepEqual(diff.append.SessionStart, [{ hooks: [definition] }]);
    assert.equal(diff.append.WorktreeCreate, undefined);
    assert.equal(!!diff.append.Interrupt, source === "codex");
    assert.deepEqual(diff.append.PreToolUse, source === "codex" ?
      [{ matcher: "^request_user_input$", hooks: [definition] }] : undefined);
    assert.equal(!!diff.append.PostToolUseFailure, source === "claude");
    assert.ok(!JSON.stringify(diff).includes(secret));
    assert.ok(definition.command.includes("保存 先"));
    assert.throws(() => additions(source, root, { hooks: { Stop: {} } }));
    assert.throws(() => handler(source, root + "$HOME"));
  }
});
