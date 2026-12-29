import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { applyEvents } from "../src/activity/store.ts";
import { cleanupCandidate } from "../src/board/cleanup.ts";
import { serve } from "../src/board/server.ts";
import { boardService } from "../src/board/service.ts";
import { cleanupLab } from "./cleanup-fixture.ts";

const approve = { branches: [], includeIgnored: false, allowNonCandidate: true };

test("個別削除は確認が必須。ブランチを既定で残し、作業場所をすぐに履歴へ移す", async t => {
  const { service, linked, git, main, id, head } = await cleanupLab(t);
  const plan = await service.cleanup("preview", { mode: "single", ids: [id] });
  assert.equal(plan.items[0]!.blocked, null);
  assert.ok(plan.items[0]!.bytes! > 0);
  assert.ok(plan.items[0]!.canDeleteBranch);
  assert.equal(plan.items[0]!.candidate, false);
  const input = { ...approve, confirmation: plan.confirmation };
  await assert.rejects(service.cleanup("remove", { ...input, allowNonCandidate: false }));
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

test("メイン・偽のパス・重複・候補外の一括指定・確認期限切れ・ロックを拒否する", async t => {
  const { service, linked, main, mainId, git, id, advance } = await cleanupLab(t);
  const options = { mode: "single", ids: [id] };
  assert.equal((await service.cleanup("preview", { ...options, ids: [mainId] })).confirmation, null);
  assert.equal((await service.cleanup("preview", { mode: "candidates", ids: [id] })).confirmation, null);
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

test("候補には閉じた完了報告・先端の包含・停止の根拠が必要。確認後の再稼働も検知する", async t => {
  const { service, id, db, linked, advance } = await cleanupLab(t, true);
  const row = service.detail(id).row;
  const project = service.list(false).projects[0]!;
  assert.ok(cleanupCandidate(row, project));
  for (const state of ["permission", "running", "stale", "awaiting_answer", "awaiting_action", "idle"] as const) {
    assert.equal(cleanupCandidate({ ...row, sessions: [{ ...row.sessions[0]!, state }] }, project), false);
  }
  assert.equal(cleanupCandidate({ ...row, sessions: [{ ...row.sessions[0]!, awaitingReply: true }] }, project), false);
  assert.equal(cleanupCandidate({ ...row, sessions: [] }, project), false);
  assert.equal(cleanupCandidate({ ...row, progress: { ...row.progress!, task: null } }, project), false);
  assert.equal(cleanupCandidate({ ...row, snapshot: { ...row.snapshot, head: "0".repeat(40) } }, project), false);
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

test("取り込み前の個別削除はブランチを残し、参照のない detached HEAD は拒否する", async t => {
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
  const input = { ...approve, confirmation: plan.confirmation };
  await assert.rejects(service.cleanup("remove", { ...input, branches: [id] }), /ブランチ/);
  assert.equal((await service.cleanup("remove", input)).results[0]?.removed, true);
  assert.equal(git(main, "rev-parse", "experiment"), tip);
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
