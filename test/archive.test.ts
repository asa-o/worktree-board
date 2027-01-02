import assert from "node:assert/strict";
import { existsSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyEvents } from "../src/activity/store.ts";
import { cleanupCandidate } from "../src/board/cleanup.ts";
import { boardService, type BoardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import type { WorktreeId } from "../src/contracts.ts";
import { openBoard } from "../src/git/database.ts";
import { scan } from "../src/git/scan.ts";
import { applyReport } from "../src/progress/store.ts";
import { cleanupLab } from "./cleanup-fixture.ts";
import { gitLab } from "./git-lab.ts";

const approve = { branches: [], includeIgnored: false, allowWarnings: true };

function history(service: BoardService, id: WorktreeId) {
  const row = service.list(true).rows.find(r => r.snapshot.worktreeId === id && r.archived === "task")!;
  return service.detail(row.id);
}

async function archive(service: BoardService, worktreeId: WorktreeId) {
  const task = service.detail(worktreeId).row.progress!.task!;
  await service.changeLink(task.taskId, { worktreeId, expectedRevision: task.revision, action: "archive" });
  const saved = history(service, worktreeId);
  const historyKey = saved.historyActions!.key;
  return {
    saved, selection: { mode: "single", ids: [worktreeId], historyKey },
    undo: (board = service) => board.changeLink(task.taskId, {
      action: "undoArchive", worktreeId, expectedRevision: task.revision, historyKey,
    }),
  };
}

test("A6 完了時と手動保管時の Git を分け、再起動後も版・終了日時・検証を保って移動だけを取り消す", async t => {
  const { service, id, db, config, run, advance, linked, commit, git } = await cleanupLab(t, true);
  const before = service.detail(id).row.progress!.task!;
  await service.correct(before.taskId, { taskId: before.taskId, expectedRevision: 1, requestId: "req_verified",
    head: before.head, worktreeId: id, title: "確認済みの検索", stage: "done", next: "配布待ち",
    verification: { status: "passed", checked: "画面試験", remaining: "別環境" } });
  const completed = history(service, id);
  assert.equal(completed.undoArchive, null);
  assert.equal(completed.historyActions!.cleanupBlocked, null);
  const original = service.detail(id);
  assert.ok(cleanupCandidate(original.row, service.list(false).projects[0]!));
  advance(2000);
  // 完了後に手動保管した時点のブランチも、完了時の観測と別に残す。
  git(linked, "switch", "-q", "-c", "feature/followup");
  const newHead = commit(linked, "保管直前.txt");
  const { saved, undo } = await archive(service, id);
  assert.equal(saved.row.snapshot.head, newHead);
  assert.equal(saved.links[0]!.branch, "feature/followup");
  assert.equal(saved.undoArchive?.title, "確認済みの検索");
  assert.equal(service.detail(id).row.progress?.task, undefined);
  assert.deepEqual(service.detail(id).undoArchive, saved.undoArchive);
  const reopened = boardService(db, config, run);
  await undo(reopened);
  const restored = reopened.detail(id);
  assert.deepEqual(restored.row.progress, original.row.progress);
  assert.deepEqual(restored.reports, original.reports);
  assert.deepEqual(restored.links, original.links);
  assert.deepEqual(history(reopened, id).row.snapshot, completed.row.snapshot);
  assert.equal(history(reopened, id).undoArchive, null);
  assert.equal(restored.row.snapshot.head, newHead);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
  await assert.rejects(undo(reopened));
});

test("A6 作業の保管後にフォルダを失っても、場所の保管と取り消しは作業履歴に作用しない", async t => {
  const { service, id, root, linked } = await cleanupLab(t, true);
  const { saved } = await archive(service, id);
  renameSync(linked, join(root, "一時退避"));
  await service.rescan({});
  const task = history(service, id);
  assert.equal(task.row.archiveAction, undefined);
  assert.equal(task.historyActions, null);
  assert.equal(task.undoArchive, null);
  assert.throws(() => service.changeArchive(task.row.id, { action: "archive" }), /状態が変わり/);
  service.changeArchive(id, { action: "archive" });
  assert.equal(service.detail(id).row.archiveAction, "restore");
  assert.deepEqual(history(service, id).row, saved.row);
  service.changeArchive(id, { action: "restore" });
  assert.equal(service.detail(id).row.progress?.task, undefined);
  assert.deepEqual(history(service, id).row, saved.row);
});

test("A6 未完了の保管を取り消すと履歴の重複がなくなり、次の保管には古い画面から操作できない", async t => {
  const { service, id, linked, head, git, main } = await cleanupLab(t, true);
  const taskId = service.detail(id).row.progress!.task!.taskId;
  await service.correct(taskId, { taskId, expectedRevision: 1, requestId: "req_reviewing", resume: true,
    head, worktreeId: id, title: "再確認", stage: "reviewing", verification: { status: "partial", checked: "単体" } });
  const initial = service.detail(id);
  const first = await archive(service, id);
  git(main, "branch", "unrelated");
  await first.undo();
  assert.deepEqual(service.detail(id).row.progress, initial.row.progress);
  assert.equal(service.list(true).rows.some(r => r.snapshot.worktreeId === id), false);
  const second = await archive(service, id);
  assert.notEqual(first.selection.historyKey, second.selection.historyKey);
  await assert.rejects(first.undo());
  assert.equal((await service.cleanup("preview", first.selection)).confirmation, null);
  git(linked, "switch", "-q", "unrelated");
  await assert.rejects(second.undo(), /ブランチ/);
  assert.equal(history(service, id).undoArchive, null);
  assert.equal((await service.cleanup("preview", second.selection)).confirmation, null);
  assert.equal(history(service, id).resumeHead, head);
});

test("A6 版4で既に保管した中止の記録も、当時の観測と現在の状態が一致すればそのまま戻せる", async t => {
  const { data, run, configs, head } = gitLab(t);
  const path = join(data, "保管済み.sqlite");
  const config = settings();
  config.save(configs({}));
  const old = openBoard(path);
  const { repositories, observedAt } = await scan(old, config.repositories, { git: run });
  const id = repositories[0]!.worktrees.find(row => !row.main)!.worktreeId!;
  const report = applyReport(old, "codex", { worktreeId: id, head, stage: "cancelled", title: "中止した作業",
    requestId: "req_legacy", create: true, expectedRevision: 0 }, observedAt, head);
  old.exec("DROP TRIGGER restore_place; DROP TABLE place_archives");
  old.exec("ALTER TABLE bindings DROP COLUMN hook_worktree_id; ALTER TABLE bindings DROP COLUMN target_at");
  old.exec("DROP INDEX place_links; ALTER TABLE task_worktrees DROP COLUMN archive_digest; ALTER TABLE task_worktrees DROP COLUMN archive_observation_id");
  old.prepare("UPDATE task_worktrees SET ended_at=?, reason='archived', last_revision=1").run(observedAt);
  old.exec("PRAGMA user_version=4");
  old.close();
  using db = openBoard(path);
  const service = boardService(db, config, run);
  const past = history(service, id);
  assert.equal(past.historyActions!.cleanupBlocked, null);
  await service.changeLink(report.taskId!, { worktreeId: id, action: "undoArchive", expectedRevision: 1,
    historyKey: past.undoArchive!.key });
  assert.deepEqual(service.detail(id).row.progress, past.row.progress);
  assert.equal(history(service, id).row.alsoCurrent, true);
  assert.equal(service.detail(id).row.progress!.task!.closedAt, observedAt);
  assert.deepEqual(db.prepare("PRAGMA foreign_key_check").all(), []);
});

test("A6 同じ作業を別の場所で更新しても、保管していた旧版で上書きや削除をしない", async t => {
  const { service, id, mainId, head } = await cleanupLab(t, true);
  const { saved, undo, selection } = await archive(service, id);
  const taskId = saved.row.progress!.task!.taskId;
  await service.correct(taskId, { taskId, expectedRevision: 1, requestId: "req_newer", resume: true, head,
    worktreeId: mainId, title: "新しい報告", stage: "testing" });
  const past = history(service, id);
  assert.equal(past.row.progress!.task!.revision, 1);
  assert.equal(past.undoArchive, null);
  assert.match(past.historyActions!.cleanupBlocked!, /版/);
  await assert.rejects(undo());
  assert.equal((await service.cleanup("preview", selection)).confirmation, null);
  assert.equal(service.detail(mainId).row.progress!.task!.revision, 2);
});

test("A6 保管時の未追跡とステージ済みの変更を保ち、件数が同じままの編集も取り消し直前に検出する", async t => {
  const { service, id, linked, git } = await cleanupLab(t, true);
  const file = join(linked, "未追跡.txt");
  writeFileSync(file, "最初");
  writeFileSync(join(linked, "sample.txt"), "追加");
  git(linked, "add", "sample.txt");
  const first = await archive(service, id);
  assert.match(first.saved.historyActions!.cleanupBlocked!, /未コミット/);
  await first.undo();
  const second = await archive(service, id);
  writeFileSync(file, "変更後のメモ");
  await assert.rejects(second.undo(), /未コミット変更/);
  assert.equal(service.detail(id).row.progress?.task, undefined);
  assert.equal(history(service, id).row.snapshot.changes?.untracked, 1);
  assert.equal((await service.cleanup("preview", second.selection)).confirmation, null);
});

test("A6 先端変更・同名再作成を直前に検出し、履歴から新しい場所を操作しない", async t => {
  const { service, id, linked, main, git, commit } = await cleanupLab(t, true);
  const { undo, selection, saved } = await archive(service, id);
  commit(linked, "保管後.txt");
  await assert.rejects(undo(), /先端/);
  assert.ok(history(service, id).historyActions!.cleanupBlocked);
  git(main, "worktree", "remove", linked);
  git(main, "worktree", "add", "-q", linked, "probe");
  await assert.rejects(undo());
  assert.equal(service.detail(saved.row.id).historyActions, null);
  assert.equal((await service.cleanup("preview", selection)).confirmation, null);
  assert.ok(existsSync(linked));
});

test("履歴からの削除は個別の確認が必須。削除後は報告が残り、再操作できない", async t => {
  const { service, id, linked, main, git, head } = await cleanupLab(t, true);
  const { saved, selection, undo } = await archive(service, id);
  assert.equal(saved.historyActions!.cleanupBlocked, null);
  await assert.rejects(service.cleanup("preview", { ...selection, mode: "candidates" }));
  await assert.rejects(service.cleanup("preview", { ...selection, ids: [saved.row.id] }));
  const plan = await service.cleanup("preview", selection);
  assert.ok(plan.confirmation);
  assert.match(plan.items[0]!.warnings.join(" "), /完了報告/);
  assert.equal(plan.items[0]?.path, linked);
  const params = { ...approve, confirmation: plan.confirmation };
  await assert.rejects(service.cleanup("remove", { ...params, allowWarnings: false }));
  const result = await service.cleanup("remove", params);
  assert.deepEqual(result.results, [{ id, removed: true, branchRemoved: false, error: null }]);
  assert.equal(existsSync(linked), false);
  assert.equal(git(main, "rev-parse", "probe"), head);
  assert.equal(service.detail(id).row.archived, "ended");
  const past = service.detail(saved.row.id);
  assert.deepEqual(past.row.progress, saved.row.progress);
  assert.equal(past.historyActions, null);
  assert.equal(past.undoArchive, null);
  await assert.rejects(undo());
});

test("一覧にも残る完了履歴は現在の削除候補として確認でき、確認後の未追跡ファイルを保護する", async t => {
  const { service, id, linked } = await cleanupLab(t, true);
  const past = history(service, id);
  assert.equal(past.undoArchive, null);
  const selection = { mode: "single", ids: [id], historyKey: past.historyActions!.key };
  const plan = await service.cleanup("preview", selection);
  assert.ok(plan.confirmation);
  assert.deepEqual(plan.items[0]!.warnings, []);
  writeFileSync(join(linked, "残す.txt"), "変更");
  const outcome = await service.cleanup("remove", { ...approve, confirmation: plan.confirmation });
  assert.match(outcome.results[0]!.error!, /未追跡/);
  assert.ok(existsSync(linked));
});

test("確認後に取り消して再保管した場合や別の作業を保管した場合は古い履歴から削除しない", async t => {
  const { service, id, linked, head, db, config, run } = await cleanupLab(t, true);
  const first = await archive(service, id);
  const plan = await service.cleanup("preview", first.selection);
  assert.ok(plan.confirmation);
  await first.undo();
  const second = await archive(service, id);
  const result = await service.cleanup("remove", { ...approve, confirmation: plan.confirmation });
  assert.equal(result.results[0]!.removed, false);
  const other = applyReport(db, "codex", { create: true, worktreeId: id, head, expectedRevision: 0,
    requestId: "req_new_task", title: "次の作業", stage: "testing" }, new Date().toISOString(), head);
  assert.equal(other.status, "accepted");
  const reopened = boardService(db, config, run);
  assert.equal(reopened.detail(first.saved.row.id).historyActions, null);
  await reopened.changeLink(other.taskId!, { action: "archive", worktreeId: id, expectedRevision: 1 });
  await assert.rejects(second.undo(reopened));
  assert.equal((await reopened.cleanup("preview", second.selection)).confirmation, null);
  assert.ok(existsSync(linked));
});

test("作業履歴には稼働の記録を混ぜず、削除の可否は現在の稼働で再判定する", async t => {
  const { service, id, db, advance, linked } = await cleanupLab(t, true);
  const { saved, selection } = await archive(service, id);
  const plan = await service.cleanup("preview", selection);
  assert.ok(plan.confirmation);
  applyEvents(db, [{ schemaVersion: 1, worktreeId: id, source: "claude", eventId: "evt_start", kind: "turn.started",
    sessionKey: "session_resume", observedAt: new Date().toISOString() }]);
  advance(1500);
  const result = await service.cleanup("remove", { ...approve, confirmation: plan.confirmation });
  assert.equal(result.results[0]!.removed, false);
  const updated = service.detail(saved.row.id);
  assert.deepEqual(updated.row.sessions, []);
  assert.equal(updated.historyActions!.cleanupBlocked, null);
  const retry = await service.cleanup("preview", selection);
  assert.match(retry.items[0]!.warnings.join(" "), /処理中/);
  await assert.rejects(service.cleanup("remove", { ...approve, confirmation: retry.confirmation, allowWarnings: false }));
  assert.ok(existsSync(linked));
});
