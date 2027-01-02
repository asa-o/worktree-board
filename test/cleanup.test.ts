import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { publish } from "../src/activity/files.ts";
import { applyEvents } from "../src/activity/store.ts";
import { cleanupCandidate, cleanupWarnings } from "../src/board/cleanup.ts";
import { serve } from "../src/board/server.ts";
import { boardService } from "../src/board/service.ts";
import { cleanupLab } from "./cleanup-fixture.ts";

const approve = { branches: [], includeIgnored: false, allowWarnings: true };

test("個別削除は確認が必須。ブランチを既定で残し、作業場所をすぐに履歴へ移す", async t => {
  const { service, linked, git, main, id, head } = await cleanupLab(t);
  const plan = await service.cleanup("preview", { mode: "single", ids: [id] });
  assert.equal(plan.items[0]!.blocked, null);
  assert.ok(plan.items[0]!.bytes! > 0);
  assert.ok(plan.items[0]!.canDeleteBranch);
  assert.match(plan.items[0]!.warnings.join(" "), /完了報告.*稼働通知/);
  const input = { ...approve, confirmation: plan.confirmation };
  await assert.rejects(service.cleanup("remove", { ...input, allowWarnings: false }));
  await assert.rejects(service.cleanup("remove", { ...input, branches: ["wt_other"] }));
  assert.ok(existsSync(linked));
  const result = await service.cleanup("remove", input);
  assert.deepEqual(result, { results: [{ id, removed: true, branchRemoved: false, error: null }], refreshFailed: false });
  assert.equal(existsSync(linked), false);
  assert.equal(git(main, "rev-parse", "probe"), head);
  assert.equal(service.list(false).rows.length, 1);
  assert.equal(service.list(true).rows[0]?.archived, "ended");
  assert.equal(service.detail(id).events[0]?.presence, "ended");
  await assert.rejects(service.cleanup("remove", input), /無効/);
});

test("完了した追加ツリーの一括削除は確認後に変わった行を飛ばし、指定したローカルブランチだけを削除", async t => {
  const { service, ids, linked, extra, git, main, id, head } = await cleanupLab(t, true);
  const plan = await service.cleanup("preview", { mode: "candidates", ids });
  assert.deepEqual(plan.items.map(item => item.blocked), [null, null]);
  assert.ok(plan.items.every(item => item.canDeleteBranch));
  writeFileSync(join(extra, "変更.txt"), "保存する");
  const result = await service.cleanup("remove", { ...approve, confirmation: plan.confirmation, branches: [id] });
  assert.deepEqual(result.results.find(r => r.id === id), { id, removed: true, branchRemoved: true, error: null });
  assert.match(result.results.find(r => r.id !== id)!.error!, /未追跡/);
  assert.equal(existsSync(linked), false);
  assert.equal(readFileSync(join(extra, "変更.txt"), "utf8"), "保存する");
  assert.equal(git(main, "rev-parse", "feature/extra"), head);
  assert.equal(git(main, "branch", "--list", "probe"), "");
  assert.equal(service.detail(id).row.progress?.task?.stage, "done");
  assert.equal(service.list(true).rows.filter(row => row.snapshot.worktreeId === id).length, 1);
});

test("無視ファイルの件数と例を確認し、確認後の追加や容量の変化を検出する", async t => {
  const { service, linked, main, id } = await cleanupLab(t);
  mkdirSync(join(main, ".git", "info"), { recursive: true });
  writeFileSync(join(main, ".git", "info", "exclude"), "*.tmp\n");
  const file = join(linked, "控え.tmp");
  writeFileSync(file, "保存する");
  const options = { mode: "single", ids: [id] };
  const plan = await service.cleanup("preview", options);
  assert.deepEqual(plan.items[0]!.examples, ["控え.tmp"]);
  assert.equal(plan.items[0]!.ignored, 1);
  const input = { ...approve, confirmation: plan.confirmation };
  await assert.rejects(service.cleanup("remove", input), /確認項目/);
  writeFileSync(file, "別の内容を保存する");
  const stale = await service.cleanup("remove", { ...input, includeIgnored: true });
  assert.equal(stale.results[0]!.removed, false);
  assert.ok(existsSync(file));
  const next = await service.cleanup("preview", options);
  const result = await service.cleanup("remove", { ...input, includeIgnored: true, confirmation: next.confirmation });
  assert.equal(result.results[0]!.removed, true);
  assert.equal(existsSync(linked), false);
});

test("メイン・偽のパス・重複・確認期限切れ・ロックを拒否する", async t => {
  const { service, linked, main, mainId, git, id, advance } = await cleanupLab(t);
  const options = { mode: "single", ids: [id] };
  assert.equal((await service.cleanup("preview", { ...options, ids: [mainId] })).confirmation, null);
  assert.ok((await service.cleanup("preview", { mode: "candidates", ids: [id] })).confirmation);
  await assert.rejects(service.cleanup("preview", { ...options, path: linked }));
  await assert.rejects(service.cleanup("preview", { ...options, ids: [id, mainId] }));
  await assert.rejects(service.cleanup("preview", { mode: "candidates", ids: [id, id] }));
  const plan = await service.cleanup("preview", options);
  assert.ok(plan.confirmation);
  advance(300_000);
  await assert.rejects(service.cleanup("remove", { ...approve, confirmation: plan.confirmation }), /無効/);
  git(main, "worktree", "lock", linked);
  assert.equal((await service.cleanup("preview", options)).confirmation, null);
  assert.ok(existsSync(linked) && existsSync(main));
});

test("稼働や未完了は追加確認で扱う。確認後の再稼働は古い同意で削除しない", async t => {
  const { service, id, db, linked, advance } = await cleanupLab(t, true);
  const row = service.detail(id).row;
  const project = service.list(false).projects[0]!;
  assert.ok(cleanupCandidate(row, project));
  const warnings = (r: typeof row) => {
    assert.ok(cleanupCandidate(r, project));
    return cleanupWarnings(r, project, service.list(false)).join(" ");
  };
  assert.equal(warnings(row), "");
  for (const state of ["permission", "running", "stale", "awaiting_answer", "awaiting_action", "idle"] as const) {
    assert.match(warnings({ ...row, sessions: [{ ...row.sessions[0]!, state }] }), /Codex/);
  }
  assert.match(warnings({ ...row, sessions: [{ ...row.sessions[0]!, awaitingReply: true }] }), /回答待ち/);
  assert.match(warnings({ ...row, sessions: [] }), /稼働通知/);
  assert.match(warnings({ ...row, progress: { ...row.progress!, task: null, conflicts: 1 } }), /完了報告.*未解決/);
  assert.match(warnings({ ...row, snapshot: { ...row.snapshot, head: "0".repeat(40) } }), /先端/);
  for (const state of ["mapped", "candidate", "outside", "pending"] as const) {
    assert.equal(cleanupCandidate({ ...row, snapshot: { ...row.snapshot, integration: { state, reason: "mapping" } } }, project), false);
  }
  const plan = await service.cleanup("preview", { mode: "candidates", ids: [id] });
  applyEvents(db, [{ schemaVersion: 1, worktreeId: id, source: "claude", eventId: "evt_start", kind: "turn.started",
    sessionKey: "session_resume", observedAt: new Date().toISOString() }]);
  advance(1500);
  const result = await service.cleanup("remove", { ...approve, confirmation: plan.confirmation });
  assert.equal(result.results[0]!.removed, false);
  assert.ok(existsSync(linked));
});

test("受信エラーは製品ごとに復旧を判定し、新たなエラーは再確認と同意を求める", async t => {
  const { db, config, run, id, data, linked } = await cleanupLab(t, true);
  const service = boardService(db, config, run, { root: data });
  service.tick();
  const options = { mode: "candidates", ids: [id] };
  const error = join(data, "diagnostics", "codex.json");
  const lastAt = service.diagnostics().reception.sources.codex.lastAt!;
  publish(error, { issue: "write", at: new Date(Date.parse(lastAt) - 1).toISOString() });
  const recovered = await service.cleanup("preview", options);
  assert.deepEqual(recovered.items[0]!.warnings, []);
  assert.ok(existsSync(error));
  publish(error, { issue: "write", at: lastAt });
  const stale = await service.cleanup("remove", { ...approve, confirmation: recovered.confirmation });
  assert.equal(stale.results[0]!.removed, false);
  const next = await service.cleanup("preview", options);
  assert.match(next.items[0]!.warnings.join(" "), /Codex.*受信箱への保存失敗/);
  await assert.rejects(service.cleanup("remove", { ...approve, confirmation: next.confirmation, allowWarnings: false }));
  assert.ok(existsSync(linked));
  const approved = await service.cleanup("remove", { ...approve, confirmation: next.confirmation });
  assert.ok(approved.results[0]!.removed);
  assert.ok(existsSync(error));
});

test("個別の比較先だけに取り込んでも削除できない。本流への取り込み後も変更があれば保護する", async t => {
  const { service, id, git, commit, main, linked } = await cleanupLab(t);
  commit(linked, "追加.txt");
  git(main, "branch", "feature-parent", "probe");
  const project = service.detail(id).row.projectId;
  await service.configure(project, { worktreeId: id, target: "feature-parent" });
  const preview = () => service.cleanup("preview", { mode: "single", ids: [id] });
  assert.match((await preview()).items[0]!.blocked!, /main.*未取り込み/);
  git(main, "merge", "--ff-only", "probe");
  git(main, "branch", "-d", "feature-parent");
  await service.rescan({});
  const plan = await preview();
  assert.ok(plan.confirmation);
  assert.match(plan.items[0]!.warnings.join(" "), /個別の比較先/);
  writeFileSync(join(linked, "sample.txt"), "作業中");
  const result = await service.cleanup("remove", { ...approve, confirmation: plan.confirmation });
  assert.match(result.results[0]!.error!, /未コミット/);
  git(linked, "add", "sample.txt");
  await service.rescan({});
  assert.match((await preview()).items[0]!.blocked!, /未コミット/);
  assert.ok(existsSync(linked));
});

test("内部の別リポジトリと変更検出を省いたファイルを保護する", async t => {
  const { service, id, linked, main, git } = await cleanupLab(t);
  const options = { mode: "single", ids: [id] };
  git(linked, "update-index", "--assume-unchanged", "sample.txt");
  assert.equal((await service.cleanup("preview", options)).confirmation, null);
  git(linked, "update-index", "--no-assume-unchanged", "sample.txt");
  mkdirSync(join(main, ".git", "info"), { recursive: true });
  writeFileSync(join(main, ".git", "info", "exclude"), "内部/\n");
  mkdirSync(join(linked, "内部", ".git"), { recursive: true });
  assert.equal((await service.cleanup("preview", options)).confirmation, null);
  assert.ok(existsSync(linked));
});

test("ローカル API は認証と同一オリジン、ID のみの厳密な指定を求める", async t => {
  const { service, id, linked } = await cleanupLab(t);
  const server = await serve(service, 0, new Map());
  t.after(server.close);
  const request = (action: string, input: object, origin = server.origin, token = server.token) =>
    fetch(server.origin + "/api/cleanup/" + action, { method: "POST",
      headers: { Origin: origin, Authorization: "Bearer " + token, "Content-Type": "application/json" }, body: JSON.stringify(input) });
  const options = { mode: "single", ids: [id] };
  assert.equal((await request("preview", options, server.origin, "invalid")).status, 401);
  assert.equal((await request("remove", options, "https://example.invalid")).status, 403);
  assert.equal((await request("remove", options)).status, 400);
  assert.equal((await request("preview", { ...options, force: true })).status, 400);
  assert.equal((await request("preview", options)).status, 200);
  assert.ok(existsSync(linked));
});

test("同一先端・同名で追加し直した場所へ以前の確認を適用しない", async t => {
  const { service, linked, main, git, id } = await cleanupLab(t);
  const { confirmation } = await service.cleanup("preview", { mode: "single", ids: [id] });
  assert.ok(confirmation);
  git(main, "worktree", "remove", "--", linked);
  git(main, "worktree", "add", "-q", linked, "probe");
  const result = await service.cleanup("remove", { ...approve, confirmation });
  assert.equal(result.results[0]?.removed, false);
  assert.ok(existsSync(join(linked, "sample.txt")));
  assert.notEqual(service.list(false).rows.find(row => row.snapshot.presence === "registered" &&
    row.snapshot.path === linked)?.id, id);
});

test("未取り込みは個別・一括とも削除不可。枝を作っても基準ブランチに含まれるまで保護する", async t => {
  const { service, linked, main, git, commit, id } = await cleanupLab(t);
  const options = { mode: "single", ids: [id] };
  git(linked, "switch", "--detach");
  const tip = commit(linked, "実験.txt");
  await service.rescan({});
  assert.equal((await service.cleanup("preview", options)).confirmation, null);
  git(linked, "switch", "-c", "experiment");
  await service.rescan({});
  const plan = await service.cleanup("preview", options);
  assert.equal(plan.items[0]!.integrated, false);
  assert.equal(plan.items[0]!.canDeleteBranch, false);
  assert.equal(plan.confirmation, null);
  assert.match(plan.items[0]!.blocked!, /main.*未取り込み/);
  assert.equal((await service.cleanup("preview", { ...options, mode: "candidates" })).confirmation, null);
  assert.ok(existsSync(linked));
  git(main, "merge", "--ff-only", "experiment");
  await service.rescan({});
  const input = { ...approve, confirmation: (await service.cleanup("preview", options)).confirmation };
  assert.equal((await service.cleanup("remove", input)).results[0]?.removed, true);
  assert.equal(git(main, "rev-parse", "experiment"), tip);
});

test("削除を受け付けた後も一覧とメモを使え、結果を複数回取得しても再実行しない", async t => {
  const { config, db, run, linked, id, mainId, git, commit, root, data, configs } = await cleanupLab(t);
  const other = join(root, "別のプロジェクト");
  git(root, "init", "-q", "-b", "main", other);
  commit(other, "開始.txt");
  config.save(configs({}, { path: other }));
  const gate = Promise.withResolvers<void>();
  const removing = Promise.withResolvers<void>();
  const service = boardService(db, config, async (cwd, args, mode, input) => {
    if (mode === "removal") { removing.resolve(); await gate.promise; }
    return run(cwd, args, mode, input);
  }, { root: data });
  await service.rescan({});
  const { confirmation } = await service.cleanup("preview", { mode: "single", ids: [id] });
  const approval = { ...approve, confirmation };
  const job = await service.cleanup("start", approval);
  const key = { id: job.id };
  try {
    assert.equal(job.phase, "waiting");
    assert.equal(job.total, 1);
    assert.throws(() => service.cleanupStatus({ ...key, path: linked }));
    await Promise.race([removing.promise, service.idle().then(() => assert.fail("削除を開始できませんでした"))]);
    assert.equal(service.cleanupStatus(key).phase, "removing");
    assert.ok(existsSync(linked));
    assert.equal(service.detail(mainId).row.id, mainId);
    assert.equal(service.memos.change(null, { action: "add", body: "削除中のメモ" })[0]?.body, "削除中のメモ");
    const tip = commit(other, "追加.txt");
    await service.rescan({});
    assert.equal(service.list(false).rows.find(row => row.snapshot.path === other)?.snapshot.head, tip);
    const pending = join(data, "inbox", "sample.report.ready");
    const head = service.detail(mainId).row.snapshot.head;
    publish(pending, { source: "codex", at: new Date().toISOString(), observedHead: head,
      report: { worktreeId: mainId, head, create: true, expectedRevision: 0, requestId: "req_deferred_example",
        title: "削除中の報告", stage: "implementing" } });
    service.tick();
    assert.ok(existsSync(pending));
    await assert.rejects(service.cleanup("start", approval), /別の操作/);
  } finally {
    gate.resolve();
    await service.idle();
  }
  service.tick();
  await service.idle();
  assert.equal(service.detail(mainId).row.progress?.task?.title, "削除中の報告");
  const done = service.cleanupStatus(key);
  assert.equal(done.phase, "done");
  assert.equal(done.completed, 1);
  assert.equal(done.result?.results[0]?.removed, true);
  assert.deepEqual(service.cleanupStatus(key), done);
  await assert.rejects(service.cleanup("start", approval), /無効/);
  assert.equal(existsSync(linked), false);
});

test("操作を重ねて実行できず、削除後に枝が動いたらブランチだけ残して報告する", async t => {
  const { config, db, run, linked, main, id, git, commit } = await cleanupLab(t);
  const tip = commit(main, "追加.txt");
  const service = boardService(db, config, async (cwd, args, mode) => {
    const value = await run(cwd, args, mode);
    if (mode === "removal" && args.includes("worktree")) git(main, "branch", "-f", "probe", tip);
    return value;
  });
  await service.rescan({});
  const options = { mode: "single", ids: [id] };
  await assert.rejects(service.cleanup("preview", options, AbortSignal.abort()));
  const { confirmation } = await service.cleanup("preview", options);
  const input = { ...approve, confirmation, branches: [id] };
  const running = service.cleanup("remove", input);
  await assert.rejects(service.cleanup("remove", input), /別の操作/);
  const outcome = await running;
  assert.ok(outcome.results[0]?.removed && !outcome.results[0]?.branchRemoved);
  assert.match(outcome.results[0].error!, /ブランチ/);
  assert.equal(git(main, "rev-parse", "probe"), tip);
  assert.equal(existsSync(linked), false);
  assert.equal(service.detail(id).row.archived, "ended");
});
