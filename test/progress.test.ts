import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { receive } from "../src/activity/receive.ts";
import { progressServer } from "../src/activity/setup.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { day } from "../src/board/maintenance.ts";
import { applyReport } from "../src/progress/store.ts";
import type { BoardReport, Source, WorktreeId } from "../src/contracts.ts";
import { openBoard } from "../src/git/database.ts";
import { invoke } from "../src/progress/channel.ts";
import { concern, initial, select } from "../src/ui/view.ts";
import { gitLab } from "./git-lab.ts";

async function prepare(t: TestContext) {
  let finish: (() => Promise<void>) | undefined;
  t.after(async () => finish?.());
  const lab = gitLab(t);
  const file = join(lab.data, "進捗.sqlite");
  const root = file + ".hooks";
  const folder = join(root, "inbox");
  const config = settings();
  config.save(lab.configs({}));
  const db = openBoard(file);
  let offset = 0;
  const service = boardService(db, config, lab.run, { root, now: () => Date.now() + offset });
  finish = async () => { await service.close(); db.close(); };
  const advance = (ms: number) => { offset += ms; };
  await service.rescan({});
  const place = (main: boolean) => service.list(false).rows.find(r => r.snapshot.main === main)!.snapshot.worktreeId!;
  const id = place(false), mainId = place(true);
  const start = async (source: Source, turn: string, cwd = lab.cwd) => {
    const raw = { cwd, session_id: "架空の会話", turn_id: turn };
    const e = await receive(root, source, { ...raw, hook_event_name: "UserPromptSubmit" });
    assert.ok(e?.turnRef);
    const stop = async () => {
      await receive(root, source, { ...raw, hook_event_name: "Stop" });
      service.tick();
      await service.idle();
    };
    return { turnRef: e.turnRef, stop };
  };
  const context = async (source: Source, input: object) => {
    const result = await invoke(file, source, "board_context", input);
    assert.equal(result.status, "ok");
    return result;
  };
  const flush = async () => { service.tick(); await service.idle(); };
  const send = async (source: Source, report: BoardReport) => {
    const pending = await invoke(file, source, "board_report", report, 0);
    assert.equal(pending.status, "pending");
    await flush();
    const item = service.detail(report.worktreeId).reports.find(r => r.requestId === report.requestId);
    assert.ok(item);
    return item;
  };
  const create: BoardReport = { requestId: "req_first", create: true, expectedRevision: 0, worktreeId: id, head: lab.head,
    title: "読書記録の検索", stage: "awaiting_review", next: "候補の順序を確認",
    verification: { status: "partial", checked: "単体試験12件成功", remaining: "実機のキーボード操作" } };
  return { ...lab, db, service, config, file, root, folder, advance, id, mainId, start, context, flush, send, create };
}

for (const first of ["claude", "codex"] as const) {
  const second = first === "claude" ? "codex" : "claude";
  test("A4 " + first + " から " + second + " に別ツリーで引き継ぎ、版違いの両方を残して選択する", async t => {
    const { service, start, context, send, id, mainId, create, main } = await prepare(t);
    const initialTurn = await start(first, "1");
    const initialContext = await context(first, { turnRef: initialTurn.turnRef });
    assert.equal(initialContext.worktreeId, id);
    assert.equal(initialContext.revision, 0);
    assert.equal(initialContext.continueReport, null);
    const saved = await send(first, { ...create, turnRef: initialTurn.turnRef });
    await initialTurn.stop();
    const taskId = saved.taskId!;
    assert.ok(saved.session);
    const review = await start(second, "1", main);
    const c = await context(second, { turnRef: review.turnRef, taskId });
    assert.ok(c.needsAssociation && c.differentWorktree);
    assert.equal(c.continueReport, null);
    assert.equal(c.worktreeId, mainId);
    assert.equal(c.summary?.next, create.next);
    assert.deepEqual(c.summary?.verification, create.verification);
    const { create: unused, ...fields } = create;
    const next: BoardReport = { ...fields, expectedRevision: c.revision, taskId, worktreeId: c.worktreeId,
      turnRef: review.turnRef, requestId: "req_review", stage: "reviewing", next: "配色も確認" };
    assert.equal((await send(second, next)).revision, 2);
    await review.stop();
    const detail = () => service.detail(id);
    assert.equal(detail().row.progress?.task?.source, second);
    assert.equal(detail().row.progress?.task?.stage, "reviewing");
    assert.equal(detail().links.length, 2);
    assert.equal(detail().links[1]?.role, "review");
    assert.equal(detail().reports[0]?.worktreeId, mainId);
    assert.notEqual(detail().reports[0]?.session, saved.session);
    assert.equal(detail().row.sessions.length, 1);
    assert.equal(service.detail(mainId).row.sessions.length, 1);
    assert.ok(!detail().row.sessions.some(s => s.missingReport));
    assert.equal(service.diagnostics().reception.sources[second].missingReports, 0);
    const conflict: BoardReport = { ...fields, taskId, requestId: "req_alternative", expectedRevision: 1,
      stage: "on_hold", next: "端末の到着待ち" };
    const other = await send(first, conflict);
    assert.equal(other.status, "conflict");
    assert.equal(detail().row.progress?.conflicts, 1);
    assert.equal(detail().row.progress?.task?.next, next.next);
    const decide = { worktreeId: id, requestId: other.requestId, expectedRevision: 2, primary: { taskId, revision: 2 } };
    await assert.rejects(service.changeLink(taskId, { ...decide, action: "accept", expectedRevision: 1 }));
    await service.changeLink(taskId, { ...decide, action: first === "claude" ? "accept" : "keep" });
    await assert.rejects(service.changeLink(taskId, { ...decide, action: "keep" }));
    const task = detail().row.progress!.task!;
    assert.equal(detail().row.progress?.conflicts, 0);
    assert.equal(task.next, first === "claude" ? conflict.next : next.next);
    assert.equal(task.revision, first === "claude" ? 3 : 2);
    assert.ok(detail().reports.some(r => r.next === conflict.next && r.decision));
    assert.ok(detail().reports.some(r => r.next === next.next));
    assert.equal(service.detail(mainId).row.progress?.task?.revision, task.revision);
  });
}

test("A4 同じターンの自己競合は次の受理で見送り、先端が変わっても履歴と最新の版を保つ", async t => {
  const { service, start, context, send, id, create, linked, commit, file } = await prepare(t);
  const { turnRef } = await start("codex", "work");
  const taskId = (await send("codex", { ...create, turnRef })).taskId!;
  const report = { taskId, turnRef, worktreeId: id, head: create.head, title: create.title,
    expectedRevision: 1, stage: "implementing", requestId: "req_work" } as const;
  assert.equal((await send("codex", report)).revision, 2);
  const stale = { ...report, requestId: "req_stale", stage: "testing" } as const;
  assert.equal((await send("codex", stale)).reason, "revision");
  await send("codex", { ...stale, requestId: "req_stale2" });
  assert.equal((await invoke(file, "codex", "board_report", report)).status, "duplicate");
  assert.equal(service.detail(id).row.progress?.conflicts, 2);
  assert.equal((await context("codex", { turnRef })).pending, 2);
  const head = commit(linked, "検索.txt");
  const next = { ...report, requestId: "req_after", expectedRevision: 2, stage: "awaiting_review" } as const;
  assert.equal((await send("codex", { ...next, requestId: "req_old_head" })).status, "outdated");
  assert.equal(service.diagnostics().reception.sources.codex.pendingReports, 2);
  const accepted = await send("codex", { ...next, head });
  const { row, reports } = service.detail(id);
  assert.equal(row.progress?.conflicts, 0);
  assert.equal(row.progress?.task?.revision, 3);
  assert.equal(row.progress?.task?.head, head);
  assert.equal(service.diagnostics().reception.sources.codex.pendingReports, 0);
  const current = await context("codex", { turnRef });
  assert.equal(current.pending, 0);
  assert.equal(current.needsAssociation, false);
  const conflicts = reports.filter(r => r.status === "conflict");
  assert.equal(conflicts.length, 2);
  assert.ok(conflicts.every(r => r.decision === "keep" && r.resolvedAt === accepted.reportedAt &&
    r.revision === null && r.expectedRevision === 1 && r.stage === "testing" && r.head === create.head));
  await assert.rejects(service.changeLink(taskId, { action: "keep", worktreeId: id,
    requestId: stale.requestId, expectedRevision: 3, primary: { taskId, revision: 3 } }));
});

test("A4 更新前から残る自己競合を起動時に解消し、後のターンの完了報告は変更しない", async t => {
  const { service, start, send, id, create, db, config, run } = await prepare(t);
  const first = await start("claude", "work");
  const taskId = (await send("claude", { ...create, turnRef: first.turnRef })).taskId!;
  const report = { taskId, turnRef: first.turnRef, worktreeId: id, head: create.head, title: create.title,
    expectedRevision: 1, stage: "testing" } as const;
  await send("claude", { ...report, requestId: "req_test" });
  await send("claude", { ...report, requestId: "req_stale" });
  const follow = await send("claude", { ...report, requestId: "req_follow", expectedRevision: 2 });
  await first.stop();
  const second = await start("claude", "finish");
  await send("claude", { ...report, requestId: "req_done", expectedRevision: 3, turnRef: second.turnRef, stage: "done" });
  await service.close();
  // 自動解消がない旧版で保存した状態を再現する。
  db.exec("UPDATE reports SET decision=NULL,resolved_at=NULL WHERE request_id='req_stale'");
  for (let i = 0; i < 2; i++) {
    const reopened = boardService(db, config, run);
    const { row, reports } = reopened.detail(id);
    assert.equal(row.progress?.conflicts, 0);
    assert.equal(row.progress?.task?.revision, 4);
    assert.equal(row.progress?.task?.stage, "done");
    assert.equal(reports.length, 5);
    const stale = reports.find(r => r.requestId === "req_stale")!;
    assert.equal(stale.decision, "keep");
    assert.equal(stale.resolvedAt, follow.reportedAt);
    assert.equal(reopened.diagnostics().reception.sources.claude.pendingReports, 0);
    await reopened.close();
  }
});

test("A4 自己競合と混在する別の報告者・場所・ターン、明示保留、未来の期待版は自動で見送らない", async t => {
  const { db, config, run, start, flush, create, id, mainId, head } = await prepare(t);
  const other = await start("codex", "before");
  await other.stop();
  const { turnRef } = await start("codex", "now");
  const claude = await start("claude", "review");
  await flush();
  const at = "2026-12-29T01:00:00.000Z";
  const taskId = applyReport(db, "codex", { ...create, turnRef }, at, head).taskId!;
  const report = { taskId, worktreeId: id, turnRef, title: create.title, head, stage: "testing" } as const;
  function write(key: string, expectedRevision: number, fields: Partial<BoardReport> = {}, source: Source | "user" = "codex") {
    return applyReport(db, source, { ...report, requestId: "req_" + key, expectedRevision, ...fields }, at, head);
  }
  assert.equal(write("review", 1, { turnRef: claude.turnRef }, "claude").revision, 2);
  assert.equal(write("work", 2).revision, 3);
  assert.equal(write("mixed", 1).status, "conflict"); // 期待版の次に他の製品が更新
  assert.equal(write("self", 2).status, "conflict");
  assert.equal(write("place", 2, { worktreeId: mainId }).status, "conflict");
  assert.equal(write("other", 2, { turnRef: other.turnRef }).status, "conflict");
  assert.equal(write("unknown", 2, { turnRef: undefined }).status, "conflict");
  assert.equal(write("manual", 2, { turnRef: undefined }, "user").status, "conflict");
  assert.equal(write("future", 4).status, "conflict");
  assert.equal(write("ask", 2, { defer: true }).status, "conflict");
  assert.equal(write("pending", 3, { defer: true }).status, "pending");
  assert.equal(write("next", 3).revision, 4);
  assert.equal(write("waiting", 3).status, "conflict");
  assert.equal(write("handover", 4, { turnRef: other.turnRef }).revision, 5);
  assert.equal(write("later", 5).revision, 6);

  const reopened = boardService(db, config, run);
  const { row, reports } = reopened.detail(id);
  assert.equal(row.progress?.conflicts, 7);
  assert.equal(row.progress?.pending, 1);
  assert.equal(reopened.detail(mainId).row.progress?.conflicts, 1);
  assert.deepEqual(reports.filter(r => r.decision).map(r => r.requestId), ["req_self"]);
  await reopened.close();
});

test("A4 自己競合の見送りに失敗したら後続の受理も取り消し、手動採用で他の競合を解消しない", async t => {
  const { start, send, service, id, db, head, create, context } = await prepare(t);
  const { turnRef } = await start("codex", "work");
  const taskId = (await send("codex", { ...create, turnRef })).taskId!;
  const report = { taskId, worktreeId: id, turnRef, title: create.title, head, stage: "testing", expectedRevision: 1 } as const;
  await send("codex", { ...report, requestId: "req_test" });
  await send("codex", { ...report, requestId: "req_left" });
  await send("codex", { ...report, requestId: "req_right" });
  const next = { ...report, requestId: "req_next", expectedRevision: 2 } as const;
  db.exec("CREATE TEMP TRIGGER fail BEFORE UPDATE OF decision ON reports BEGIN SELECT RAISE(ABORT,'試験'); END");
  assert.throws(() => applyReport(db, "codex", next, new Date().toISOString(), head), /試験/);
  db.exec("DROP TRIGGER fail");
  const after = await context("codex", { turnRef });
  assert.equal(after.revision, 2);
  assert.equal(after.pending, 2);
  await service.changeLink(taskId, { action: "accept", requestId: "req_left", worktreeId: id,
    expectedRevision: 2, primary: { taskId, revision: 2 } });
  await send("codex", { ...next, expectedRevision: 3 });
  const { row, reports } = service.detail(id);
  assert.equal(row.progress?.conflicts, 1);
  assert.equal(reports.find(r => r.requestId === "req_left")?.decision, "accept");
  assert.equal(reports.find(r => r.requestId === "req_right")?.decision, null);
});

test("メインでの取り込み待ち報告を、自分自身との先端一致で完了報告待ちに変えない", async t => {
  const { main, mainId, service, start, send, create } = await prepare(t);
  const turn = await start("codex", "1", main);
  await send("codex", { ...create, worktreeId: mainId, turnRef: turn.turnRef, stage: "awaiting_merge" });
  await turn.stop();
  const view = select(service.list(false), { ...initial, scope: "メインのみ", source: "codex", category: "取り込み待ち" });
  assert.deepEqual(view.counts, [1, 1, 0, 1, 0, 0]);
  assert.equal(view.rows[0]?.id, mainId);
  assert.equal(concern(view.rows[0]!)[1], "取り込み待ち");
  assert.equal(view.rows[0]?.progress?.task?.verification?.status, "partial");
});

test("A5 main で始めた Codex の稼働を設計書のあるツリーに移し、Claude の作業を引き継ぐ", async t => {
  const { service, start, context, send, flush, id, mainId, create, main, linked, commit, root, folder } = await prepare(t);
  const head = commit(linked, "検索の設計.md", "検索候補の表示設計");
  const design = await start("claude", "design");
  const taskId = (await send("claude", { ...create, head, turnRef: design.turnRef, stage: "designing" })).taskId!;
  await design.stop();
  const turn = await start("codex", "implement", main);
  const raw = { cwd: main, session_id: "架空の会話", turn_id: "implement" };
  const notify = async (hook_event_name: string, fields = {}) => {
    await receive(root, "codex", { ...raw, hook_event_name, ...fields });
    await flush();
  };
  const active = () => select(service.list(false), { ...initial, category: "稼働中" }).rows.map(r => r.id);
  const detail = () => service.detail(id);
  const codex = () => detail().row.sessions.find(s => s.source === "codex");
  await notify("PostToolUse", { tool_use_id: "initial" });
  assert.deepEqual(active(), [mainId]);
  const worktreePath = join(linked, "検索の設計.md");
  await context("codex", { worktreePath }); // 場所だけの参照では移動しない。
  await flush();
  assert.deepEqual(active(), [mainId]);
  const c = await context("codex", { turnRef: turn.turnRef, worktreePath });
  assert.equal(c.worktreeId, id);
  assert.equal(c.head, head);
  assert.equal(c.taskId, taskId);
  assert.equal(c.revision, 1);
  for (const file of readdirSync(folder)) assert.doesNotMatch(readFileSync(join(folder, file), "utf8"), /検索の設計|架空の会話/);
  await flush();
  assert.deepEqual(active(), [id]);
  assert.equal(detail().row.snapshot.subject, "試験 検索候補の表示設計");
  assert.equal(detail().row.progress?.task?.source, "claude");
  assert.equal(detail().row.progress?.task?.stage, "designing");
  assert.equal(detail().reports.length, 1);
  assert.equal((await context("codex", { turnRef: turn.turnRef })).worktreeId, id);
  assert.equal(service.detail(mainId).row.sessions.length, 0);
  assert.equal(detail().activity.filter(e => e.source === "codex").length, 2);
  const { create: unused, ...fields } = create;
  await send("codex", { ...fields, head, turnRef: turn.turnRef, taskId, expectedRevision: 1,
    requestId: "req_implement", stage: "implementing" });
  assert.equal(detail().row.progress?.task?.revision, 2);
  await notify("PostToolUse", { tool_use_id: "ask", tool_name: "request_user_input_async" });
  assert.ok(codex()?.awaitingReply);
  await notify("PermissionRequest");
  await notify("SessionStart", { turn_id: undefined });
  assert.deepEqual(active(), [id]);
  await turn.stop();
  assert.equal(codex()?.state, "awaiting_answer");
  assert.equal(codex()?.missingReport, false);
  assert.equal(service.detail(mainId).row.progress, undefined);
  assert.ok(detail().activity.every(e => !e.held));
  await notify("SessionEnd", { turn_id: undefined });
  assert.equal(codex()?.state, "ended");
  const next = await start("codex", "new", main);
  await flush();
  assert.deepEqual(active(), [mainId]);
  assert.equal((await context("codex", { turnRef: next.turnRef })).worktreeId, mainId);
});

test("A5 報告がなくても指定した応答だけが移り、再起動を挟んだ停止と新しい応答を区別する", async t => {
  const { service, start, context, flush, id, mainId, main, cwd, db, config, run, root, folder } = await prepare(t);
  const { turnRef } = await start("codex", "work", main);
  await receive(root, "codex", { hook_event_name: "UserPromptSubmit", session_id: "並行", turn_id: "work", cwd: main });
  await context("codex", { turnRef, worktreePath: cwd });
  const file = readdirSync(folder).find(name => name.endsWith(".report.ready"))!;
  const target = readFileSync(join(folder, file));
  await flush();
  assert.equal(service.detail(mainId).row.sessions.length, 1);
  assert.equal(service.detail(id).row.sessions[0]?.state, "running");
  assert.equal(service.detail(id).row.progress, undefined);
  await service.close();
  const reopened = boardService(db, config, run, { root });
  try {
    const tick = async () => { reopened.tick(); await reopened.idle(); };
    const raw = { session_id: "架空の会話", turn_id: "work", cwd: main };
    await receive(root, "codex", { ...raw, hook_event_name: "Stop" });
    await tick();
    const session = reopened.detail(id).row.sessions[0]!;
    assert.equal(session.state, "stopped");
    assert.ok(session.missingReport);
    assert.equal(reopened.detail(mainId).row.sessions[0]?.state, "running");
    assert.equal(reopened.diagnostics().reception.sources.codex.missingReports, 1);
    await receive(root, "codex", { ...raw, hook_event_name: "UserPromptSubmit", turn_id: "new" });
    writeFileSync(join(folder, file), target);
    await tick();
    assert.deepEqual(reopened.detail(mainId).row.sessions.map(s => s.state), ["running", "running"]);
    assert.equal(reopened.detail(id).row.sessions[0]?.state, "moved");
    assert.equal(reopened.detail(id).row.progress, undefined);
  } finally { await reopened.close(); }
});

test("A5 受理した直接報告でも稼働を移し、保留や旧版の報告では移さない", async t => {
  const { service, start, send, create, context, id, mainId, main } = await prepare(t);
  const turn = await start("codex", "work", main);
  const report = { ...create, turnRef: turn.turnRef };
  assert.equal((await send("codex", { ...report, requestId: "req_deferred", defer: true })).reason, "deferred");
  assert.equal(service.detail(mainId).row.sessions[0]?.state, "running");
  const accepted = await send("codex", report);
  assert.equal(accepted.status, "accepted");
  assert.equal((await context("codex", { turnRef: turn.turnRef })).worktreeId, id);
  const { create: unused, ...fields } = report;
  const update = { ...fields, taskId: accepted.taskId!, expectedRevision: 1, requestId: "req_update" } as const;
  await send("codex", update);
  assert.equal((await send("codex", { ...update, requestId: "req_conflict", worktreeId: mainId })).status, "conflict");
  assert.equal((await send("codex", { ...update, expectedRevision: 2, requestId: "req_old", worktreeId: mainId,
    head: "0".repeat(40) })).status, "outdated");
  assert.equal(service.detail(mainId).row.sessions.length, 0);
  assert.equal(service.detail(id).row.sessions[0]?.state, "running");
  await turn.stop();
  assert.equal(service.detail(id).row.sessions[0]?.state, "stopped");
});

test("A5 メイン配下の追加ツリーも区別し、同じ応答の古い指定を再送しても作業先を巻き戻さない", async t => {
  const { service, start, context, flush, mainId, main, linked, id, root, folder, git } = await prepare(t);
  const nested = join(main, ".claude", "worktrees", "読書 記録");
  git(main, "worktree", "add", "-q", "-b", "feature/book", nested);
  await service.rescan({});
  const nestedId = service.list(false).rows.find(r => r.snapshot.path === nested)!.id;
  const { turnRef } = await start("codex", "implement", main);
  await context("codex", { turnRef, worktreePath: linked });
  const file = readdirSync(folder).find(name => name.endsWith(".report.ready"))!;
  const old = readFileSync(join(folder, file));
  await flush();
  assert.equal(service.detail(id).row.sessions[0]?.state, "running");
  const c = await context("codex", { turnRef, worktreePath: join(nested, "sample.txt") });
  assert.equal(c.worktreeId, nestedId);
  // 終了までのフックと指定を一括で取り込む。一部の通知には応答IDがない。
  const raw = { session_id: "架空の会話", cwd: main };
  await receive(root, "codex", { ...raw, hook_event_name: "Stop", turn_id: "implement" });
  await receive(root, "codex", { ...raw, hook_event_name: "SessionEnd" });
  await flush();
  writeFileSync(join(folder, file), old);
  await flush();
  assert.deepEqual(service.detail(mainId).row.sessions, []);
  assert.deepEqual(service.detail(id).row.sessions, []);
  const { row, activity } = service.detail(nestedId);
  assert.equal(row.sessions[0]?.state, "ended");
  assert.ok(row.sessions[0]?.missingReport);
  assert.deepEqual(activity.map(e => e.kind), ["session.ended", "turn.stopped", "turn.started"]);
  assert.equal((await context("codex", { turnRef })).worktreeId, nestedId);
});

test("A5 未報告、別の編集先、検証の省略、報告後の変更と古い先端を混同しない", async t => {
  const { service, start, context, send, id, mainId, create, main, linked, commit, file, data, head } = await prepare(t);
  const detail = () => service.detail(id);
  const before = await start("claude", "first");
  await before.stop();
  assert.equal(detail().row.progress, undefined);
  assert.ok(detail().row.sessions[0]?.missingReport);
  const turn = await start("codex", "work", main);
  assert.equal((await invoke(file, "claude", "board_context", { turnRef: turn.turnRef })).status, "invalid");
  assert.equal((await invoke(file, "codex", "board_context", { worktreePath: data })).status, "invalid");
  const other = await context("codex", { turnRef: turn.turnRef, worktreePath: linked });
  assert.equal(other.worktreeId, id);
  const item = await send("codex", { ...create, turnRef: turn.turnRef });
  await turn.stop();
  assert.equal(service.detail(mainId).row.progress, undefined);
  assert.equal(service.detail(mainId).row.sessions.length, 0);
  assert.equal(detail().row.sessions.find(s => s.source === "codex")?.missingReport, false);
  assert.equal(detail().row.sessions.find(s => s.source === "claude")?.state, "stopped");
  assert.equal(detail().row.progress?.task?.verification?.remaining, create.verification?.remaining);
  const changed = commit(linked, "変更.txt");
  const c = await context("codex", { worktreePath: linked });
  assert.equal(c.head, changed);
  assert.ok(c.headChanged);
  const { create: unused, verification, ...fields } = create;
  const update: BoardReport = { ...fields, expectedRevision: 1, taskId: item.taskId!, requestId: "req_old", stage: "done" };
  const old = await send("claude", update);
  assert.equal(old.status, "outdated");
  assert.equal(old.reason, "head");
  assert.equal(detail().row.progress?.task?.revision, 1);
  assert.equal(detail().row.progress?.task?.head, head);
  await service.rescan({});
  assert.equal(detail().row.snapshot.head, changed);
  const latest = await send("codex", { ...update, requestId: "req_next", head: changed, stage: "awaiting_merge" });
  assert.equal(latest.session, null);
  assert.equal(latest.verification, undefined);
  assert.equal(detail().row.progress?.outdated, 0);
  const waiting = () => select(service.list(false), { ...initial, category: "取り込み待ち" });
  assert.equal(waiting().rows.length, 1);
  assert.equal(waiting().counts[3], 1);
  assert.equal(service.diagnostics().reception.sources.claude.missingReports, 1);
});

test("A6 再送、完了、別作業、再開、登録終了と再起動で作業と過去の Git を維持する", async t => {
  const { db, service, send, id, create, file, config, run, git, main, linked, advance, commit } = await prepare(t);
  const done = { ...create, stage: "done" } as const;
  const first = await send("claude", done);
  const taskId = first.taskId!;
  assert.equal((await invoke(file, "claude", "board_report", done)).status, "duplicate");
  assert.equal((await invoke(file, "claude", "board_report", { ...done, stage: "testing" })).status, "invalid");
  assert.equal((await invoke(file, "codex", "board_report", done)).status, "invalid");
  assert.equal(service.detail(id).reports.length, 1);
  const { create: unused, ...fields } = create;
  const continuation = { ...fields, requestId: "req_again", expectedRevision: 1, taskId } as const;
  assert.equal((await send("codex", continuation)).reason, "closed");
  assert.equal(service.detail(id).row.progress?.task?.stage, "done");
  await service.changeLink(taskId, { action: "keep", requestId: continuation.requestId, worktreeId: id,
    expectedRevision: 1, primary: { taskId, revision: 1 } });
  await service.correct(taskId, { ...continuation, resume: true, requestId: "req_restart" });
  assert.equal(service.list(true).rows.length, 0);
  assert.equal(service.detail(id).row.progress?.task?.revision, 2);
  await send("codex", { ...continuation, requestId: "req_close", expectedRevision: 2, stage: "done" });
  const saved = service.list(true).rows[0]!;
  const newHead = commit(linked, "別機能.txt");
  await service.rescan({});
  const next = await send("codex", { ...create, requestId: "req_other", title: "別の機能", head: newHead });
  assert.notEqual(next.taskId, taskId);
  assert.equal(service.detail(saved.id).row.snapshot.head, create.head);
  assert.equal(service.detail(id).reports.length, 1);
  git(main, "worktree", "remove", linked);
  await service.rescan({});
  advance(31000);
  await service.rescan({});
  const reopened = boardService(db, config, run);
  const history = reopened.list(true);
  assert.equal(history.rows.length, 2);
  for (const q of [taskId, create.title, create.head, "候補の順序"]) {
    const past = select(history, { ...initial, query: q, stage: "done" });
    assert.equal(past.rows.length, 1);
    assert.equal(past.rows[0]!.progress?.task?.taskId, taskId);
  }
  assert.equal(reopened.detail(id).row.archived, "ended");
  assert.equal(reopened.detail(id).row.progress?.task?.title, "別の機能");
  assert.equal(reopened.detail(saved.id).row.progress?.task?.verification?.remaining, create.verification?.remaining);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("A4 既存の作業先で同じ機能の新規報告が重なっても、判断待ちは応答ごとに最新の1件にする", async t => {
  const { service, start, context, send, flush, id, create, main, linked, commit, file } = await prepare(t);
  const taskId = (await send("claude", create)).taskId!;
  const primary = { taskId, revision: 1 };
  const head = commit(linked, "候補.txt");
  const first = await start("codex", "first", main);
  const target = await context("codex", { turnRef: first.turnRef, worktreePath: linked });
  assert.equal(target.headChanged, true);
  await flush();
  const old: BoardReport = { ...create, requestId: "req_old", title: "検索候補の表示", head, turnRef: first.turnRef };
  await send("codex", { ...old, stage: "researching", requestId: "req_start" });
  await send("codex", old);
  const after = commit(linked, "表示.txt");
  const done = { ...old, head: after, stage: "done", requestId: "req_finish" } as const;
  await send("codex", done);
  await first.stop();
  const { turnRef } = await start("codex", "second", main);
  await context("codex", { turnRef, worktreePath: linked });
  for (const [i, stage] of (["researching", "implementing", "testing", "testing"] as const).entries()) {
    await send("codex", { ...old, turnRef, stage, head: after, requestId: `req_other_${i}`, next: "確認 " + i });
  }
  const detail = service.detail(id);
  assert.equal(detail.row.progress?.pending, 2);
  assert.equal(service.diagnostics().reception.sources.codex.pendingReports, 2);
  assert.deepEqual(detail.row.progress?.task, target.summary);
  assert.equal(detail.reports.length, 8);
  assert.deepEqual(detail.reports.filter(r => r.reason === "occupied" && !r.decision).map(r => r.requestId),
    ["req_other_3", done.requestId]);
  assert.deepEqual(detail.reports.filter(r => r.groupSize).map(r => r.groupSize), [4, 3]);
  const earlier = detail.reports.find(r => r.requestId === old.requestId)!;
  assert.equal(earlier.head, head);
  assert.equal(earlier.decision, "superseded");
  assert.ok(!earlier.taskId && !earlier.revision);
  assert.equal(earlier.resolvedAt, detail.reports.find(r => r.requestId === done.requestId)!.reportedAt);
  assert.equal((await invoke(file, "codex", "board_report", old)).status, "pending");
  const pending = await context("codex", { turnRef });
  assert.equal(pending.pending, 2);
  assert.equal(pending.needsAssociation, false);
  assert.deepEqual(pending.continueReport, { taskId, expectedRevision: 1 });
  const decide = { worktreeId: id, expectedRevision: 0, primary };
  await assert.rejects(service.changeLink("new", { ...decide, action: "accept", requestId: old.requestId }));
  await service.changeLink("new", { ...decide, action: "keep", requestId: done.requestId });
  await service.changeLink("new", { ...decide, action: "attach", requestId: "req_other_3" });
  const current = await context("codex", { turnRef });
  assert.equal(current.pending, 0);
  assert.equal(current.summary?.next, "確認 3");
  assert.equal(current.revision, 2);
  assert.equal(current.taskId, taskId);
  assert.equal(service.detail(id).reports.length, 9);
  // 手動で関連付けた後の新規報告には、それまでの件数を引き継がない。
  const another = await send("codex", { ...old, head: after, turnRef, requestId: "req_again" });
  assert.equal(another.groupSize, 1);
  await service.changeLink("new", { ...decide, action: "accept", requestId: another.requestId,
    primary: { taskId, revision: 2 } });
  assert.notEqual(service.detail(id).row.progress?.task?.taskId, taskId);
  assert.equal(service.detail(id).row.progress?.pending, 0);
  assert.equal(service.list(true).rows.find(r => r.progress?.task?.taskId === taskId)?.progress?.task?.revision, 2);
});

test("A4 新規候補と同じ応答・機能の継続報告が受理されたら判断を終え、保存失敗時は元に戻す", async t => {
  const { start, send, service, db, create, context, id, head } = await prepare(t);
  const saved = await send("claude", create);
  const { turnRef } = await start("codex", "work");
  const candidate: BoardReport = { ...create, turnRef, requestId: "req_candidate" };
  await send("codex", candidate);
  const before = await context("codex", { turnRef });
  assert.ok(before.continueReport);
  assert.equal(before.pending, 1);
  const report = { ...before.continueReport, worktreeId: id, title: create.title, stage: "done", turnRef,
    requestId: "req_finish", head } as const;
  db.exec("CREATE TEMP TRIGGER fail BEFORE UPDATE OF decision ON reports BEGIN SELECT RAISE(ABORT,'試験'); END");
  assert.throws(() => applyReport(db, "codex", report, new Date().toISOString(), head), /試験/);
  db.exec("DROP TRIGGER fail");
  assert.equal((await context("codex", { turnRef })).pending, 1);
  const accepted = await send("codex", report);
  assert.equal(accepted.revision, 2);
  assert.equal(accepted.taskId, saved.taskId);
  const current = await context("codex", { turnRef });
  assert.equal(current.continueReport, null);
  assert.equal(current.pending, 0);
  assert.equal(service.detail(id).reports.find(r => r.requestId === candidate.requestId)?.decision, "superseded");
});

test("A4 主作業と衝突した新規報告を起動時にも整理し、明示保留や別の機能・作業IDを維持する", async t => {
  const { db, config, run, service, start, flush, create, id, mainId, head } = await prepare(t);
  const { turnRef } = await start("codex", "work");
  await flush();
  const stamp = (i: number) => new Date(1000 * i).toISOString();
  const primary = applyReport(db, "claude", create, stamp(0), head);
  const other = applyReport(db, "claude", { ...create, worktreeId: mainId, requestId: "req_main" }, stamp(1), head);
  const report = (i: number, fields: Partial<BoardReport> = {}) => applyReport(db, "codex",
    { ...create, turnRef, requestId: "req_" + i, ...fields }, stamp(i), head);
  const explicit = { taskId: other.taskId!, expectedRevision: 1, create: undefined };
  assert.equal(report(2, explicit).reason, "occupied");
  report(3, explicit);
  report(4, { defer: true });
  report(5, { turnRef: undefined });
  report(6, { turnRef: undefined });
  report(7, { title: "別の作業" });
  report(8, { worktreeId: mainId });
  report(10);
  report(9); // 先に届いた新しい報告を巻き戻さない。
  report(11, { head: "0".repeat(40) });
  await service.close();
  db.exec("UPDATE reports SET decision=NULL, resolved_at=NULL WHERE request_id='req_9'");
  for (let i = 0; i < 2; i++) {
    const reopened = boardService(db, config, run);
    const { row, reports } = reopened.detail(id);
    assert.equal(row.progress?.task?.taskId, primary.taskId);
    assert.equal(row.progress?.pending, 7);
    assert.equal(reopened.detail(mainId).row.progress?.pending, 1);
    assert.deepEqual(reports.filter(r => r.decision).map(r => [r.requestId, r.resolvedAt]), [["req_9", stamp(10)]]);
    await reopened.close();
  }
});

test("A4 主作業の衝突と明示保留、手動関連付けと保管、訂正時の版違いは勝手に上書きしない", async t => {
  const { service, send, id, mainId, create } = await prepare(t);
  const taskId = (await send("claude", create)).taskId!;
  const alternative = await send("codex", { ...create, title: "新しい作業", requestId: "req_new" });
  assert.equal(alternative.reason, "occupied");
  await service.changeLink(taskId, { action: "link", worktreeId: mainId, expectedRevision: 1 });
  assert.equal(service.detail(mainId).row.progress?.task?.taskId, taskId);
  await service.changeLink("new", { action: "accept", worktreeId: id, requestId: alternative.requestId,
    expectedRevision: 0, primary: { taskId, revision: 1 } });
  assert.equal(service.detail(id).row.progress?.task?.title, "新しい作業");
  assert.equal(service.list(true).rows.length, 1);
  const { create: unused, ...fields } = create;
  const correction = { ...fields, taskId, expectedRevision: 1, worktreeId: mainId, requestId: "req_correct", title: "訂正後" };
  await service.correct(taskId, correction);
  await assert.rejects(service.correct(taskId, { ...correction, title: "同時訂正", requestId: "req_conflict" }), /版が変わり/);
  assert.equal(service.detail(mainId).row.progress?.task?.title, "訂正後");
  assert.equal(service.detail(mainId).row.progress?.conflicts, 1);
  assert.equal(service.list(true).rows[0]!.progress?.task?.revision, 1);
  await service.changeLink(taskId, { action: "archive", expectedRevision: 2, worktreeId: mainId });
  assert.equal(service.detail(mainId).row.progress?.task, null);
  assert.equal(service.list(true).rows.length, 2);
  assert.equal((await send("claude", { ...create, worktreeId: mainId, defer: true, requestId: "req_defer" })).reason, "deferred");
});

test("A5 stdio MCP と診断 CLI は同じ契約で入力・製品・場所を検査し、対象外の情報を残さない", async t => {
  const { env, file, cwd, id, folder, service, create, start } = await prepare(t);
  const { turnRef } = await start("codex", "1");
  service.watch();
  const client = new Client({ name: "progress-test", version: "0.1.0" });
  const server = progressServer("codex", file);
  const transport = new StdioClientTransport({ ...server, cwd, env, stderr: "pipe" });
  let errors = 0;
  transport.stderr?.on("data", data => { errors += data.length; });
  const cli = (name: string, input: unknown) => {
    const args = server.args.map(arg => arg === "mcp" ? name : arg);
    const result = spawnSync(server.command, args, { encoding: "utf8", env, cwd,
      windowsHide: true, timeout: 6000, input: JSON.stringify(input) });
    assert.equal(result.stderr, "");
    return JSON.parse(result.stdout);
  };
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ["board_context", "board_report"]);
    assert.ok(tools.every(t => t.inputSchema.additionalProperties === false));
    const call = async (name: string, args: Record<string, unknown>) => {
      const response = await client.callTool({ name, arguments: args });
      const [item] = response.content as { text: string }[];
      return JSON.parse(item!.text);
    };
    const context = await call("board_context", { turnRef });
    assert.equal(context.worktreeId, id);
    assert.deepEqual(cli("board_context", { worktreePath: cwd }), context);
    const bad = "token=架空の秘密";
    for (const extra of [{ title: bad }, { secret: bad }, { source: "claude" }, { turnRef: "turn_unknown" },
      { head: create.head.slice(0, 12) }, { worktreeId: "wt_unregistered" }, { title: "題".repeat(81) }]) {
      const input = { ...create, ...extra };
      assert.deepEqual(await call("board_report", input), { status: "invalid" });
      assert.deepEqual(cli("board_report", input), { status: "invalid" });
    }
    assert.deepEqual(readdirSync(folder), []);
    const message = { ...create, turnRef };
    const result = await call("board_report", message);
    assert.equal(result.status, "accepted");
    assert.equal(cli("board_report", message).status, "duplicate");
    assert.equal(service.detail(id).row.progress?.task?.revision, 1);
    assert.doesNotMatch(JSON.stringify(service.detail(id)), /架空の会話|架空の秘密|turn_/);
  } finally { await client.close(); }
  assert.equal(errors, 0);
});

test("A6 停止中に保存した報告は再開時の先端で判定し、DB 中断・確定後の再送・送信失敗を区別する", async t => {
  const { file, service, folder, db, id, commit, linked, create, config, run, root } = await prepare(t);
  const queue = () => invoke(file, "codex", "board_report", create, 0);
  const pending = await queue();
  assert.equal(pending.status, "pending");
  assert.ok("observedAt" in pending && pending.observedAt);
  assert.equal(service.detail(id).reports.length, 0);
  const path = join(folder, readdirSync(folder)[0]!);
  const contents = readFileSync(path, "utf8");
  await service.close();
  const resumed = boardService(db, config, run, { root });
  commit(linked, "再開前.txt");
  db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON reports BEGIN SELECT RAISE(ABORT,'試験'); END");
  resumed.tick();
  await resumed.idle();
  assert.equal(resumed.diagnostics().reception.failure, "database");
  assert.equal(readFileSync(path, "utf8"), contents);
  db.exec("DROP TRIGGER fail");
  resumed.tick();
  await resumed.idle();
  assert.equal(resumed.detail(id).reports[0]?.status, "outdated");
  assert.equal(resumed.detail(id).row.progress?.task, null);
  writeFileSync(path, contents);
  resumed.tick();
  await resumed.idle();
  assert.equal(resumed.detail(id).reports.length, 1);
  assert.deepEqual(readdirSync(folder), []);
  renameSync(folder, folder + "-off");
  assert.equal((await invoke(file, "claude", "board_report", { ...create, requestId: "req_fail" })).status, "failed");
  await resumed.close();
});

test("A4 保留した報告を主作業に関連付け、採用後の再送に同じ作業ID・版を返す", async t => {
  const { file, service, send, id, create } = await prepare(t);
  const taskId = (await send("claude", create)).taskId!;
  const candidate = { ...create, defer: true, requestId: "req_link", next: "表記の見直し" } as const;
  assert.equal((await send("codex", candidate)).status, "pending");
  await service.changeLink("new", { action: "attach", worktreeId: id, expectedRevision: 0,
    requestId: candidate.requestId, primary: { taskId, revision: 1 } });
  assert.equal(service.detail(id).row.progress?.task?.next, candidate.next);
  assert.equal(service.detail(id).row.progress?.task?.source, "codex");
  assert.equal(service.detail(id).row.progress?.pending, 0);
  assert.equal(service.list(true).rows.length, 0);
  assert.deepEqual(await invoke(file, "codex", "board_report", candidate), { status: "duplicate", taskId, revision: 2 });
});

test("A5 別の登録リポジトリの作業ID・応答の指定と同名再作成した旧世代への報告は受け付けない", async t => {
  const { file, service, send, start, flush, id, create, root, linked, main, git, head, folder } = await prepare(t);
  const taskId = (await send("claude", create)).taskId!;
  const other = join(root, "..", "別プロジェクト");
  git(main, "init", "--quiet", "--initial-branch=main", "--template=", other);
  git(other, "commit", "--allow-empty", "-qm", "別の登録先");
  await service.configure(null, { path: other, target: "main" });
  const otherId = service.list(false).rows.find(r => r.snapshot.path === other)!.id;
  const { create: unused, ...fields } = create;
  const report = { ...fields, requestId: "req_incorrect", expectedRevision: 1, taskId };
  assert.equal((await invoke(file, "codex", "board_context", { worktreePath: other, taskId })).status, "invalid");
  assert.equal((await invoke(file, "codex", "board_report", { ...report, worktreeId: otherId })).status, "invalid");
  const { turnRef } = await start("codex", "work", main);
  await flush();
  assert.equal((await invoke(file, "codex", "board_context", { worktreePath: other, turnRef })).status, "invalid");
  assert.equal((await invoke(file, "codex", "board_report", { ...create, requestId: "req_cross", worktreeId: otherId, turnRef })).status, "invalid");
  assert.equal((await invoke(file, "codex", "board_context", { worktreePath: linked, turnRef })).status, "ok");
  git(main, "worktree", "remove", linked);
  git(main, "worktree", "add", "--quiet", "--detach", linked, head);
  assert.equal((await invoke(file, "codex", "board_report", report)).status, "invalid");
  await flush();
  assert.deepEqual(readdirSync(folder), []);
  await service.rescan({});
  assert.equal(service.detail(id).row.progress?.task?.revision, 1);
  const replacement = service.list(false).rows.find(r => r.id !== id && r.snapshot.path === linked)!;
  assert.equal(replacement.progress, undefined);
  assert.deepEqual(replacement.sessions, []);
  assert.equal(service.list(false).rows.find(r => r.snapshot.path === main)?.sessions[0]?.state, "running");
});

test("長期停滞は7日で要確認になり、定期走査では延長せず実際の変更・報告・活動で解除する", async t => {
  const { db, data, configs, run, head, linked, commit } = gitLab(t);
  const path = join(data, "設定.json");
  const root = join(data, "受信");
  const config = settings(path);
  config.save(configs({}));
  let time = Date.parse("2026-12-20T00:00:00.000Z");
  const now = () => time;
  const stamp = () => new Date(time).toISOString();
  const service = boardService(db, config, run, { root, now });
  await service.rescan({});
  const [main, extra] = service.list(false).rows.toSorted((a, b) => Number(b.snapshot.main) - Number(a.snapshot.main));
  const id = extra!.snapshot.worktreeId!;
  const create = { requestId: "req_stalled", worktreeId: id, create: true, expectedRevision: 0,
    title: "更新の確認", stage: "implementing", head };
  const taskId = applyReport(db, "claude", create, stamp(), head).taskId!;
  applyReport(db, "codex", { ...create, requestId: "req_closed", worktreeId: main!.id, stage: "done" }, stamp(), head);
  const reported = stamp();
  const tick = async (ms: number) => { time += ms; service.tick(); await service.idle(); };
  const stalled = () => service.detail(id).row.stalledSince;
  await tick(7 * day - 1000);
  assert.equal(stalled(), undefined);
  const notified: string[] = [];
  service.changes.on("change", (ids?: string[]) => notified.push(...ids ?? []));
  await tick(1000);
  assert.equal(stalled(), reported);
  assert.ok(notified.includes(id));
  assert.equal(concern(service.detail(id).row)[1], "長期停滞");
  assert.equal(select(service.list(false), { ...initial, category: "要確認" }).rows.length, 1);
  assert.ok(service.list(true).rows.every(row => !row.stalledSince));
  commit(main!.snapshot.path, "比較先のみ.txt");
  await tick(day);
  assert.equal(stalled(), reported);
  assert.throws(() => service.setInactivity({ days: 0 }));
  assert.throws(() => service.setInactivity({ days: 3651 }));
  service.setInactivity({ days: 10 });
  assert.equal(stalled(), undefined);
  service.setInactivity({ days: 2 });
  assert.equal(stalled(), reported);
  service.keep({ events: 30, diagnostics: 7 });
  assert.equal(settings(path).inactivityDays, 2);
  writeFileSync(join(linked, "追加.txt"), "例");
  await service.rescan({});
  assert.equal(stalled(), undefined);
  const modified = stamp();
  // 変化時刻を保存していなかった版の観測だけでも、最初の再走査で変化を遡る。
  db.prepare("UPDATE observations SET payload=json_remove(payload,'$.gitChangedAt') WHERE worktree_id=?").run(id);
  await tick(day);
  assert.equal(service.detail(id).row.snapshot.gitChangedAt, modified);
  assert.equal(stalled(), undefined);
  await tick(day);
  assert.equal(stalled(), modified);
  const nextHead = commit(linked, "追加.txt");
  await service.rescan({});
  assert.equal(stalled(), undefined);
  await tick(2 * day);
  assert.ok(stalled());
  await service.correct(taskId, { taskId, worktreeId: id, requestId: "req_fresh", head: nextHead,
    title: "更新の確認", stage: "testing", expectedRevision: 1 });
  assert.equal(stalled(), undefined);
  await tick(2 * day);
  assert.ok(stalled());
  await receive(root, "claude", { cwd: linked, session_id: "新規", hook_event_name: "UserPromptSubmit" }, stamp());
  await tick(0);
  assert.equal(stalled(), undefined);
  await service.close();
});

test("A3 受信箱の257件目に開始通知があっても順序を保ち、報告を一度だけ受理する", async t => {
  const { start, folder, create, file, context, flush, db, service, id } = await prepare(t);
  const { turnRef } = await start("codex", "backlog");
  const original = join(folder, readdirSync(folder)[0]!);
  const event = JSON.parse(readFileSync(original, "utf8"));
  renameSync(original, join(folder, "最後.ready"));
  for (let i = 0; i < 256; i++) {
    writeFileSync(join(folder, String(255 - i).padStart(3, "0") + ".ready"), JSON.stringify({
      ...event, kind: "tool.used", ordinal: i + 2, eventId: "evt_" + i.toString(16).padStart(64, "0"),
    }));
  }
  const report = { ...create, turnRef };
  assert.equal((await context("codex", { turnRef })).worktreeId, id);
  assert.equal((await invoke(file, "codex", "board_report", report, 0)).status, "pending");
  await flush();
  assert.equal(db.prepare("SELECT count(*) n FROM events").get()!.n, 256);
  assert.equal(service.detail(id).reports.length, 0);
  await flush();
  assert.equal(db.prepare("SELECT count(*) n FROM events WHERE held IS NULL").get()!.n, 257);
  assert.equal((await context("codex", { turnRef })).revision, 1);
  assert.equal(service.detail(id).reports[0]?.status, "accepted");
  assert.equal((await invoke(file, "codex", "board_report", report, 0)).status, "duplicate");
  assert.deepEqual(readdirSync(folder), []);
});

test("A5 引き継ぎ後の報告漏れは最新の親応答で判定し、前任者の漏れは診断に残す", async t => {
  const { start, send, service, id, create, root, linked, flush } = await prepare(t);
  await (await start("claude", "first")).stop();
  assert.equal(concern(service.detail(id).row)[1], "今回の報告なし");
  const next = await start("codex", "next");
  await send("codex", { ...create, stage: "implementing", turnRef: next.turnRef });
  await next.stop();
  await receive(root, "claude", { cwd: linked, hook_event_name: "SessionEnd", session_id: "架空の会話" });
  await flush();
  assert.equal(concern(service.detail(id).row)[1], "");
  assert.ok(service.detail(id).row.sessions.every(s => !s.missingReport));
  assert.equal(service.diagnostics().reception.sources.claude.missingReports, 1);
});

test("A6 作業先が不変でも完了時の比較先を読み直して履歴を固定する", async t => {
  const { service, send, id, create, linked, main, git, commit } = await prepare(t);
  const head = commit(linked, "統合.txt");
  await service.rescan({});
  assert.equal(service.detail(id).row.snapshot.integration.state, "outside");
  git(main, "merge", "--ff-only", head);
  await send("codex", { ...create, stage: "done", head });
  const past = service.list(true).rows[0]!;
  assert.equal(past.snapshot.integration.state, "same");
  assert.equal(past.snapshot.targetHead, head);
  commit(main, "その後.txt");
  await service.rescan({});
  assert.equal(service.detail(id).row.snapshot.integration.state, "included");
  assert.equal(service.detail(past.id).row.snapshot.targetHead, head);
});

test("G1 main の優先走査で比較先が動いた別の場所も再判定して配信する", async t => {
  const { service, start, id, main, linked, git, commit, advance, flush } = await prepare(t);
  const head = commit(linked, "比較.txt");
  await service.rescan({});
  git(main, "merge", "--ff-only", head);
  const ids: string[] = [];
  service.changes.on("change", (changed?: string[]) => ids.push(...changed ?? []));
  await (await start("claude", "merge", main)).stop();
  advance(501);
  await flush();
  assert.equal(service.detail(id).row.snapshot.integration.state, "same");
  assert.ok(ids.includes(id));
});

test("A6 定期走査より先に完了報告が届いても、報告時の先端と判定を保管する", async t => {
  const { service, send, id, create, linked, commit } = await prepare(t);
  const head = commit(linked, "先端.txt");
  const saved = await send("claude", { ...create, stage: "done", head });
  const archived = service.list(true).rows[0]!;
  assert.equal(archived.progress?.task?.taskId, saved.taskId);
  assert.equal(archived.snapshot.head, head);
  assert.equal(archived.snapshot.integration.state, "outside");
  commit(linked, "後続.txt");
  await service.rescan({});
  assert.notEqual(service.detail(id).row.snapshot.head, head);
  assert.equal(service.detail(archived.id).row.snapshot.head, head);
});
