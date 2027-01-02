import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { settings } from "../src/board/settings.ts";
import { openBoard } from "../src/git/database.ts";
import { placeOf } from "../src/windows/view/location.ts";
import { longLab } from "./residual-fixture.ts";
import { cleanupLab } from "./cleanup-fixture.ts";
import { start } from "./windows-client.ts";

async function completedJob(call: Awaited<ReturnType<typeof launchLocal>>["call"], job: { id: string }) {
  for (let i = 0; i < 300; i++) {
    const status = await call("cleanup_status", { id: job.id });
    if (status.phase === "done") {
      assert.equal(status.completed, status.total);
      return status.result;
    }
    assert.notEqual(status.phase, "failed");
    await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.fail("削除処理が終わりません");
}

async function local(t: TestContext, completed = false) {
  return launchLocal(await cleanupLab(t, completed));
}

async function launchLocal(lab: Awaited<ReturnType<typeof cleanupLab>>, history = false) {
  const dir = join(lab.env.LOCALAPPDATA, "net.worktree-board.desktop");
  mkdirSync(dir);
  const file = join(dir, "board.sqlite");
  lab.db.prepare("VACUUM INTO ?").run(file);
  settings(file + ".json").save(lab.config.repositories);
  const runtime = resolve("src-tauri/runtime");
  const host = start(join(runtime, "board-node.exe"), join(runtime, "core.mjs"),
    { cwd: lab.data, env: lab.env, windowsHide: true, timeout: 60000 });
  const { generation } = await host.call("hello");
  const call = (op: string, args = {}, error?: string) => host.call(op, { generation, ...args }, error);
  const board = await host.settled(history);
  const linked = board.rows.find(r => r.id === lab.id)!;
  const place = placeOf(linked);
  const end = async () => {
    await host.call("shutdown");
    assert.equal((await host.exit)[0], 0);
  };
  return { ...lab, host, generation, call, linkedRow: linked, place, board, end };
}

test("T07 メモの版と移動、保存設定、控えからの別名復旧、監視停止後の記録削除", async t => {
  const { host, call, linkedRow, end, main, linked } = await local(t);
  try {
    const project = linkedRow.projectId;
    const change = (change: object, error?: string, id: string | null = project) =>
      call("change_memo", { project: id, change }, error);
    await change({ action: "add", body: "token: sample" }, "invalid");
    const [memo] = await change({ action: "add", body: "作業の **メモ**" });
    const first = { id: memo.id, revision: 1 };
    const [pinned] = await change({ action: "pin", ...first, pinned: true });
    assert.equal(pinned.revision, 2);
    await change({ action: "edit", ...first, body: "古い版" }, "conflict");
    assert.deepEqual(await change({ action: "move", ...first, revision: 2, destination: null }), []);
    await change({ action: "delete", ...first, revision: 3 }, "conflict");
    const [moved] = await call("list_memos", { project: null });
    assert.equal(moved.revision, 3);
    assert.equal(moved.pinned, true);
    await call("set_inactivity", { revision: 0, days: 3 });
    const retention = { events: 14, diagnostics: 2 };
    await call("set_retention", { revision: 0, retention }, "conflict");
    await call("set_retention", { revision: 1, retention });
    assert.equal((await host.settled()).inactivityDays, 3);
    assert.deepEqual((await host.settled()).retention, retention);
    await call("create_backup", { revision: 2, path: main }, "invalid");
    const backup = await call("create_backup", { revision: 2 });
    assert.equal((await call("list_backups"))[0].id, backup.id);
    await change({ action: "delete", id: moved.id, revision: 3 }, undefined, null);
    await call("restore_backup", { backup: "../" }, "invalid");
    const copy = await call("restore_backup", { backup: backup.id });
    assert.notEqual((await call("restore_backup", { backup: backup.id })).dir, copy.dir);
    const path = join(copy.dir, "board.sqlite");
    using db = openBoard(path, true);
    assert.equal(db.prepare("SELECT body FROM memos").get()!.body, memo.body);
    assert.equal(db.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(settings(path + ".json").inactivityDays, 3);
    assert.deepEqual(settings(path + ".json").retention, retention);
    assert.deepEqual(await call("list_memos", { project: null }), []);
    writeFileSync(join(backup.dir, "board.sqlite.json"), "{}");
    await call("restore_backup", { backup: backup.id }, "backup");
    await call("preview_erasure", { project }, "conflict");
    await call("edit_project", { project, revision: 2, patch: { monitoring: false } });
    assert.equal((await host.settled(true)).rows.length, 2);
    const [entry] = await change({ action: "add", body: "停止後" });
    const preview = () => call("preview_erasure", { project });
    const erase = (confirmation: string, error?: string) => call("erase_records", { project, revision: 3, confirmation }, error);
    const before = await preview();
    assert.equal(before.memos, 1);
    await change({ action: "edit", id: entry.id, revision: 1, body: "変更" });
    await erase(before.confirmation, "conflict");
    await erase((await preview()).confirmation);
    assert.equal((await host.settled(true)).rows.length, 0);
    for (const dir of [main, linked]) assert.ok(existsSync(join(dir, "sample.txt")));
    await end();
  } finally { host.child.kill(); }
});

test("T07 所在不明の保管・復帰と再検出時の自動復帰", async t => {
  const { call, host, linked, root, id, end } = await local(t);
  try {
    const away = join(root, "一時退避");
    renameSync(linked, away);
    await host.call("rescan");
    const row = async (history: boolean) => (await host.settled(history)).rows.find(r => r.id === id)!;
    const missing = await row(false);
    assert.equal(missing.archiveAction, "archive");
    assert.ok(missing.snapshot.subject && missing.snapshot.lastSeen);
    const place = placeOf(missing);
    await call("archive_place", { place: { ...place, registration: 99 }, action: "archive" }, "conflict");
    await call("archive_place", { place, action: "archive" });
    const saved = await row(true);
    assert.equal(saved.archiveAction, "restore");
    await call("archive_place", { place: placeOf(saved), action: "restore" });
    assert.equal((await row(false)).archiveAction, "archive");
    await call("archive_place", { place, action: "archive" });
    renameSync(away, linked);
    await host.call("rescan");
    assert.equal((await row(false)).snapshot.presence, "registered");
    assert.equal(await row(true), undefined);
    await end();
  } finally { host.child.kill(); }
});

const approval = { branches: [], allowWarnings: true, includeIgnored: false };

test("T07・T08 保管取消の版と世代、履歴を起点とした確認、ブランチと報告を残す削除", async t => {
  const { call, host, end, id, linkedRow, place, main, linked, git, head } = await local(t, true);
  try {
    const task = linkedRow.progress!.task!;
    const decision = { worktreeId: id, action: "archive", expectedRevision: task.revision };
    const input = { taskId: task.taskId, place, decision };
    await call("change_link", { taskId: task.taskId, decision }, "invalid");
    await call("archive_task", { ...input, place: { ...place, registration: 999 } }, "conflict");
    await call("archive_task", input);
    const history = async () => {
      const saved = (await host.settled(true)).rows.find(r => r.snapshot.worktreeId === id && r.archived === "task")!;
      return call("read_place", placeOf(saved));
    };
    const archived = await history();
    assert.ok(archived.undoArchive);
    const undo = { taskId: task.taskId, place: placeOf(archived.row),
      decision: { ...decision, action: "undoArchive", historyKey: archived.undoArchive.key } };
    await call("archive_task", undo);
    assert.deepEqual((await call("read_place", place)).row.progress.task, task);
    await call("archive_task", undo, "conflict");
    await call("archive_task", input);
    const { historyActions } = await history();
    const preview = await call("preview_cleanup", { mode: "single", places: [place], historyKey: historyActions.key });
    assert.ok(preview.confirmation);
    const confirm = { approval: { ...approval, confirmation: preview.confirmation } };
    const result = await completedJob(call, await call("confirm_cleanup", confirm));
    assert.equal(result.results[0].removed, true);
    assert.equal(existsSync(linked), false);
    assert.equal(git(main, "rev-parse", "probe"), head);
    assert.equal((await history()).row.progress.task.taskId, task.taskId);
    await call("confirm_cleanup", confirm, "conflict");
    await end();
  } finally { host.child.kill(); }
});

test("T08 登録が終了した履歴でだけ残存フォルダを確認し、別の同意で整理する", async t => {
  const lab = await longLab(t, true);
  const plan = await lab.service.cleanup("preview", lab.selection);
  const partial = await lab.service.cleanup("remove", { ...approval, includeIgnored: true, confirmation: plan.confirmation });
  assert.ok(partial.results[0]?.partial);
  const { call, host, end, place, main, linked } = await launchLocal(lab, true);
  try {
    assert.ok((await call("read_place", place)).residual);
    const input = { mode: "residual", places: [place] };
    await call("preview_cleanup", { ...input, path: main }, "invalid");
    await call("preview_cleanup", { ...input, places: [{ ...place, registration: 999 }] }, "conflict");
    const preview = await call("preview_cleanup", input);
    assert.ok(preview.items[0].residual && preview.items[0].ignored === 1);
    const approved = { ...approval, includeIgnored: true, confirmation: preview.confirmation };
    await call("confirm_cleanup", { approval: approved }, "failed");
    assert.ok(existsSync(linked));
    const result = await completedJob(call, await call("confirm_cleanup", { approval: { ...approved, residual: true } }));
    assert.ok(result.results[0].removed);
    assert.ok(!existsSync(linked) && existsSync(join(main, "sample.txt")));
    await end();
  } finally { host.child.kill(); }
});

test("T08 未同意、ロック、無視ファイル、確認後の変更、対象外の操作を拒否する", async t => {
  const { call, host, end, place, main, linked, board, git } = await local(t);
  try {
    const preview = (args = {}, error?: string) => call("preview_cleanup", { mode: "single", places: [place], ...args }, error);
    await preview({ places: [{ ...place, id: "shared_place" }] }, "invalid");
    await preview({ places: [{ ...place, head: "a".repeat(40) }] }, "conflict");
    await preview({ places: [place, place], mode: "candidates" }, "invalid");
    await preview({ mode: "candidates", places: Array.from({ length: 101 }, (_, i) => ({ ...place, id: "wt_" + i })) }, "invalid");
    await preview({ path: main }, "invalid");
    assert.equal((await preview({ places: [placeOf(board.rows.find(r => r.snapshot.main)!)] })).confirmation, null);
    const batch = await preview({ mode: "candidates" });
    assert.match(batch.items[0].warnings.join(" "), /完了報告/);
    await call("confirm_cleanup", { approval: { ...approval, confirmation: batch.confirmation, allowWarnings: false } }, "failed");
    await call("confirm_cleanup", { approval: { ...approval, confirmation: randomUUID() } }, "conflict");
    git(main, "worktree", "lock", linked);
    assert.equal((await preview()).confirmation, null);
    git(main, "worktree", "unlock", linked);
    mkdirSync(join(main, ".git", "info"), { recursive: true });
    writeFileSync(join(main, ".git", "info", "exclude"), "*.tmp\n");
    const ignored = join(linked, "保存.tmp");
    writeFileSync(ignored, "控え");
    const plan = await preview();
    assert.equal(plan.items[0].ignored, 1);
    const confirm = (patch = {}, error?: string) => call("confirm_cleanup",
      { approval: { ...approval, confirmation: plan.confirmation, ...patch } }, error);
    await confirm({}, "failed");
    await confirm({ includeIgnored: true, allowWarnings: false }, "failed");
    writeFileSync(ignored, "変更した控え");
    assert.equal((await completedJob(call, await confirm({ includeIgnored: true }))).results[0].removed, false);
    assert.equal(readFileSync(ignored, "utf8"), "変更した控え");
    // Git の無視対象でもジャンクションは拒否し、リンク先の情報を削除しない。
    writeFileSync(join(main, ".git", "info", "exclude"), "*.tmp\n参照\n");
    symlinkSync(main, join(linked, "参照"), "junction");
    const protectedLink = await preview();
    assert.equal(protectedLink.confirmation, null);
    assert.match(protectedLink.items[0].blocked, /リンク/);
    assert.ok(existsSync(join(main, "sample.txt")));
    await end();
  } finally { host.child.kill(); }
});

test("T08 一括確認後に未追跡ファイルが増えた場所を保護し、もう一方だけ枝も削除する", async t => {
  const { call, host, end, board, extra, linked, id, main, git } = await local(t, true);
  try {
    const places = board.rows.filter(r => !r.snapshot.main).map(placeOf);
    const { confirmation } = await call("preview_cleanup", { mode: "candidates", places });
    assert.ok(confirmation);
    writeFileSync(join(extra, "残す.txt"), "保持");
    const job = await call("confirm_cleanup", { approval: { ...approval, branches: [id], confirmation, allowWarnings: false } });
    assert.equal(job.total, 2);
    assert.equal(job.phase, "waiting");
    await call("cleanup_status", { id: "invalid" }, "invalid");
    await call("cleanup_status", { id: randomUUID() }, "missing");
    const [memo] = await call("change_memo", { project: null, change: { action: "add", body: "削除中のメモ" } });
    assert.equal(memo.body, "削除中のメモ");
    assert.notEqual((await call("cleanup_status", { id: job.id })).phase, "done");
    const result = await completedJob(call, job);
    assert.equal(result.results.length, 2);
    assert.equal(result.results.filter((r: { removed: boolean }) => r.removed).length, 1);
    assert.ok(existsSync(join(extra, "残す.txt")));
    assert.equal(existsSync(linked), false);
    assert.equal(git(main, "branch", "--list", "probe"), "");
    await end();
  } finally { host.child.kill(); }
});

test("T07 長いメモの保存応答と読み出しを100件ずつに区切る", async t => {
  const { host, call, end } = await local(t);
  try {
    const project = null;
    const text = "旅".repeat(3950);
    for (let i = 0; i < 101; i++) {
      const page = await call("change_memo", { project, change: { action: "add", body: text + i } });
      assert.equal(page.length, Math.min(100, i + 1));
    }
    const next = await call("list_memos", { project, offset: 100 });
    assert.equal(next.length, 1);
    assert.equal(next[0].body, text + 0);
    await call("list_memos", { project, offset: -100 }, "invalid");
    await end();
  } finally { host.child.kill(); }
});
