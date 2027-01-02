import assert from "node:assert/strict";
import { existsSync, mkdirSync, readFileSync, renameSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { boardService } from "../src/board/service.ts";
import { GitRemovalError, removalReason } from "../src/git/read.ts";
import { cleanupLab } from "./cleanup-fixture.ts";
import { longLab } from "./residual-fixture.ts";

const approval = { allowWarnings: true, includeIgnored: true, branches: [] };
const windows = { skip: process.platform !== "win32" };

test("長い無視ファイルを含むツリーを設定変更なしで削除する", async t => {
  const { service, file, linked, main, selection, residual } = await longLab(t, false);
  assert.ok(file.length >= 260);
  const before = readFileSync(join(main, ".git", "config"));
  await assert.rejects(service.cleanup("preview", residual));
  const preview = await service.cleanup("preview", selection);
  assert.equal(preview.items[0]!.ignored, 1);
  const result = await service.cleanup("remove", { ...approval, confirmation: preview.confirmation });
  assert.ok(result.results[0]?.removed, JSON.stringify(result));
  assert.ok(!existsSync(linked));
  assert.deepEqual(readFileSync(join(main, ".git", "config")), before);
});

test("長いパスで Git 登録だけ消えたら原因を示し、再起動後も追加確認でフォルダだけ削除する", windows, async t => {
  const { service, file, linked, main, git, db, config, run, id, selection, residual } = await longLab(t, true);
  const preview = await service.cleanup("preview", selection);
  const outcome = await service.cleanup("remove", { ...approval, branches: [id], confirmation: preview.confirmation });
  const status = outcome.results[0]!;
  assert.equal(status.partial, true, JSON.stringify(status));
  assert.match(status.error!, /Git 登録削除済み.*長すぎ/);
  assert.ok(!status.removed && !status.branchRemoved && !outcome.refreshFailed);
  assert.ok(existsSync(file) && !existsSync(join(linked, ".git")));
  assert.equal(service.detail(id).row.archived, "ended");
  const reopened = boardService(db, config, run);
  assert.ok(reopened.detail(id).residual);
  await assert.rejects(reopened.cleanup("preview", { ...residual, ids: [id, "wt_another"] }));
  assert.equal((await reopened.cleanup("preview", selection)).confirmation, null);
  const plan = await reopened.cleanup("preview", residual);
  assert.ok(plan.confirmation, plan.items[0]!.blocked ?? "");
  assert.equal(plan.items[0]!.ignored, 1);
  const input = { ...approval, confirmation: plan.confirmation, residual: true };
  for (const invalid of [{ residual: false }, { allowWarnings: false }, { includeIgnored: false }, { branches: [id] }]) {
    await assert.rejects(reopened.cleanup("remove", { ...input, ...invalid }));
  }
  assert.ok(existsSync(file));
  const result = await reopened.cleanup("remove", input);
  assert.ok(result.results[0]!.removed, JSON.stringify(result));
  assert.ok(!existsSync(linked) && existsSync(join(main, "sample.txt")));
  assert.ok(git(main, "branch", "--list", "probe"));
  assert.equal(reopened.detail(id).residual, undefined);
  await assert.rejects(reopened.cleanup("remove", input));
});

async function oldHistory(t: TestContext) {
  const lab = await cleanupLab(t);
  const { id, db, linked, git, main, run, config, service } = lab;
  await service.rescan({});
  const away = join(lab.root, "退避");
  renameSync(linked, away);
  git(main, "worktree", "prune", "--expire=now");
  renameSync(away, linked);
  unlinkSync(join(linked, ".git"));
  db.prepare("UPDATE observations SET payload=json_remove(payload,'$.rootIdentity') WHERE worktree_id=?").run(id);
  db.prepare("UPDATE worktrees SET first_seen=last_seen WHERE id=?").run(id);
  const next = boardService(db, config, run, { now: () => Date.now() + 60000 });
  await service.rescan({});
  await next.rescan({});
  const preview = () => next.cleanup("preview", { mode: "residual", ids: [id] });
  assert.ok(next.detail(id).residual);
  return { ...lab, next, preview, away };
}

test("旧版で識別情報を保存していない場所も登録終了履歴から個別に整理できる", async t => {
  const { next, preview, linked, id, main } = await oldHistory(t);
  const plan = await preview();
  assert.ok(plan.confirmation);
  const input = { ...approval, confirmation: plan.confirmation, residual: true };
  const result = await next.cleanup("remove", input);
  assert.ok(result.results[0]?.removed);
  assert.ok(!existsSync(linked) && existsSync(join(main, "sample.txt")));
  assert.equal(next.detail(id).row.archived, "ended");
  await assert.rejects(next.cleanup("remove", input), /無効/);
});

test("旧版の履歴を照合し、確認後の変更・未知のファイル・同名再作成を保護する", async t => {
  const { linked, next, preview, away } = await oldHistory(t);
  const plan = await preview();
  assert.ok(plan.confirmation, plan.items[0]?.blocked ?? "");
  assert.match(plan.items[0]!.warnings.join(" "), /旧版/);
  const file = join(linked, "sample.txt");
  const original = readFileSync(file);
  writeFileSync(file, "未コミット");
  assert.equal((await preview()).confirmation, null);
  const result = await next.cleanup("remove", { ...approval, residual: true, confirmation: plan.confirmation });
  assert.ok(!result.results[0]!.removed);
  assert.equal(readFileSync(file, "utf8"), "未コミット");
  writeFileSync(file, original);
  writeFileSync(join(linked, "要保存.txt"), "保護");
  assert.equal((await preview()).confirmation, null);
  renameSync(linked, away);
  mkdirSync(linked);
  writeFileSync(file, original);
  assert.equal((await preview()).confirmation, null);
  assert.ok(existsSync(file));
});

test("登録終了後でもリンクや別リポジトリ・再登録のある場所は削除しない", async t => {
  const { main, linked, preview } = await oldHistory(t);
  mkdirSync(join(linked, "別", ".git"), { recursive: true });
  assert.equal((await preview()).confirmation, null);
  renameSync(join(linked, "別"), join(main, "退避"));
  symlinkSync(main, join(linked, "参照"), "junction");
  assert.equal((await preview()).confirmation, null);
  writeFileSync(join(linked, ".git"), "gitdir: dummy");
  assert.equal((await preview()).confirmation, null);
  assert.ok(existsSync(join(main, "sample.txt")));
});

test("削除失敗の原因を分類し、Git の出力やファイル名を返さない", async t => {
  assert.match(removalReason("Filename too long"), /パス/);
  assert.match(removalReason("other", true), /120秒/);
  assert.match(removalReason("Directory not empty"), /残って/);
  const { db, run, linked, id, config } = await cleanupLab(t);
  const service = boardService(db, config, (cwd, args, mode) => {
    if (mode === "removal") throw new GitRemovalError(removalReason("private-name: Permission denied"));
    return run(cwd, args, mode);
  });
  const { confirmation } = await service.cleanup("preview", { mode: "single", ids: [id] });
  const result = await service.cleanup("remove", { ...approval, confirmation });
  assert.equal(result.results[0]!.failed, true);
  assert.match(result.results[0]!.error!, /権限.*Git 登録は残って/);
  assert.doesNotMatch(JSON.stringify(result), /private-name/);
  assert.ok(existsSync(linked));
});
