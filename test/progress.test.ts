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
    const saved = await send(first, { ...create, turnRef: initialTurn.turnRef });
    await initialTurn.stop();
    const taskId = saved.taskId!;
    assert.ok(saved.session);
    const review = await start(second, "1", main);
    const c = await context(second, { turnRef: review.turnRef, taskId });
    assert.ok(c.needsAssociation && c.differentWorktree);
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
  assert.equal(service.detail(mainId).row.sessions[0]?.missingReport, false);
  assert.equal(detail().row.sessions[0]?.source, "claude");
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

test("A5 別の登録リポジトリの作業IDと同名再作成した旧世代への報告は受け付けない", async t => {
  const { file, service, send, id, create, root, linked, main, git, head, folder } = await prepare(t);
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
  git(main, "worktree", "remove", linked);
  git(main, "worktree", "add", "--quiet", "--detach", linked, head);
  assert.equal((await invoke(file, "codex", "board_report", report)).status, "invalid");
  assert.deepEqual(readdirSync(folder), []);
  await service.rescan({});
  assert.equal(service.detail(id).row.progress?.task?.revision, 1);
  const replacement = service.list(false).rows.find(r => r.id !== id && r.snapshot.path === linked)!;
  assert.equal(replacement.progress, undefined);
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
