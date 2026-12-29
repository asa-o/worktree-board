import assert from "node:assert/strict";
import { mkdirSync, renameSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { history } from "../src/git/database.ts";
import { parseList, parseStatus } from "../src/git/parse.ts";
import { scan } from "../src/git/scan.ts";
import { gitLab } from "./git-lab.ts";

test("G3 未追跡ディレクトリ、改名、ステージ前後の変更と衝突を重複なく数える", async t => {
  const { main, linked, git, cwd, check, commit } = gitLab(t);
  writeFileSync(join(cwd, "1"), "a");
  writeFileSync(join(cwd, "2"), "b");
  assert.deepEqual((await check()).linkedRow.changes, {
    tracked: 0, staged: 0, unstaged: 0, conflicts: 0, untracked: 1, renamed: 0,
  });
  git(linked, "mv", "sample.txt", "改名 後.txt");
  writeFileSync(join(linked, "改名 後.txt"), "変更中\n");
  commit(main, "sample.txt", "main");
  assert.deepEqual((await check()).linkedRow.changes, {
    tracked: 1, staged: 1, unstaged: 1, conflicts: 0, untracked: 1, renamed: 1,
  });
  commit(linked, "改名 後.txt", "probe");
  assert.throws(() => git(linked, "merge", "main"));
  const row = (await check()).linkedRow;
  assert.equal(row.changes?.conflicts, 1);
  assert.equal(row.integration.state, "outside");
});

test("G3 初期化ロック中・index 不在は変更数を出さず、履歴判定は維持する", async t => {
  const { main, linked, git, check } = gitLab(t);
  git(main, "worktree", "lock", "--reason", "initializing", linked);
  const index = join(git(linked, "rev-parse", "--absolute-git-dir"), "index");
  renameSync(index, index + ".saved");
  const result = await check();
  assert.equal(result.partial, true);
  assert.equal(result.linkedRow.locked, true);
  assert.equal(result.linkedRow.changes, null);
  assert.equal(result.linkedRow.integration.state, "same");
  assert.ok(result.linkedRow.issues.includes("index_missing"));
  assert.equal(result.mainRow.changes?.tracked, 0);
  renameSync(index + ".saved", index);
  assert.equal((await check()).linkedRow.changes?.tracked, 0);
});

test("G3 detached HEAD の到達性、bare の管理元と初回コミット前を分ける", async t => {
  const { main, linked, root, git, check, commit, head } = gitLab(t);
  git(linked, "switch", "-q", "--detach", head);
  const detached = (await check()).linkedRow;
  assert.equal(detached.branch, null);
  assert.equal(detached.detached, true);
  assert.equal(detached.reachable, true);
  commit(linked, "到達不可.txt");
  const extra = (await check()).linkedRow;
  assert.equal(extra.reachable, false);
  assert.equal(extra.integration.state, "outside");
  assert.equal(extra.worktreeId, detached.worktreeId);

  const bare = join(root, "管理.git");
  git(main, "init", "--bare", "-q", bare);
  const managed = (await check({ path: bare })).mainRow;
  assert.equal(managed.integration.reason, "bare");
  assert.equal(managed.changes, null);
  const initial = join(root, "初回");
  git(main, "init", "--initial-branch=main", "-q", initial);
  const unborn = (await check({ path: initial })).mainRow;
  assert.equal(unborn.head, null);
  assert.equal(unborn.integration.reason, "unborn");
  assert.equal(unborn.changes?.tracked, 0);
});

test("G3 NUL 区切りの旧パスをファイルと誤認せず、不完全な出力は拒否する", () => {
  const raw = "# branch.oid (initial)\0# branch.head main\0" +
    "2 R. N... 100644 100644 100644 abc abc R100 新名\0? 旧名\n記号\0? 新規\0";
  assert.equal(parseStatus(raw).counts.untracked, 1);
  assert.throws(() => parseStatus(raw.slice(0, -1)));
  assert.throws(() => parseStatus(""));
  assert.throws(() => parseList("worktree /tmp/例\0HEAD abc\0detached\0\0"));
  assert.throws(() => parseList(""));
});

test("G4 同一の先端・日本語と空白・管理元の二重登録・移動・消失と再作成を追跡する", async t => {
  const { main, linked, cwd, root, git, check, configs, db, run } = gitLab(t);
  const initial = await check();
  const id = initial.linkedRow.worktreeId!;
  assert.ok(id && id !== initial.mainRow.worktreeId);
  assert.equal(initial.mainRow.head, initial.linkedRow.head);
  assert.equal(initial.linkedRow.generation, 1);
  const duplicate = await scan(db, configs({}, { path: cwd }), { git: run, now: () => new Date(initial.mainRow.observedAt) });
  assert.equal(duplicate.repositories[1]?.repositoryId, initial.repositoryId);
  assert.deepEqual(duplicate.repositories[1]?.issues, ["duplicate"]);
  const moved = join(root, "移動 先");
  git(main, "worktree", "move", linked, moved);
  git(moved, "branch", "-m", "改名");
  const movedRow = (await check({}, { seconds: 1 })).worktrees.find(row => row.path === moved)!;
  assert.equal(movedRow.worktreeId, id);
  assert.equal(movedRow.branch, "改名");
  git(main, "worktree", "remove", moved);
  const missing = (await check({}, { seconds: 5 })).worktrees.find(w => w.worktreeId === id)!;
  assert.equal(missing.presence, "missing");
  assert.equal(missing.changes, null);
  assert.equal((await check({}, { seconds: 34 })).worktrees.find(w => w.worktreeId === id)?.endedAt, null);
  const ended = (await check({}, { seconds: 35 })).worktrees.find(w => w.worktreeId === id)!;
  assert.equal(ended.presence, "ended");
  git(main, "worktree", "add", "-q", "-b", "probe", linked, "main");
  const rebuilt = (await check({}, { seconds: 36 })).linkedRow;
  assert.notEqual(rebuilt.worktreeId, id);
  assert.equal(rebuilt.generation, 2);
  const past = history(db, id);
  assert.equal(past[0]?.repositories[0]?.worktrees[0]?.endedAt, ended.endedAt);
  assert.equal(past.at(-1)?.repositories[0]?.worktrees[0]?.path, linked);
});

test("G4 走査間の同名再作成でも管理ディレクトリの実体が変われば旧世代を分離する", async t => {
  const { main, linked, git, check } = gitLab(t);
  const before = (await check()).linkedRow;
  git(main, "worktree", "remove", linked);
  git(main, "worktree", "add", "-q", linked, "probe");
  const after = await check({}, { seconds: 1 });
  assert.equal(after.linkedRow.generation, 2);
  assert.notEqual(after.linkedRow.worktreeId, before.worktreeId);
  assert.equal(after.worktrees.find(row => row.worktreeId === before.worktreeId)?.presence, "missing");
  const end = await check({}, { seconds: 31 });
  assert.equal(end.worktrees.find(row => row.worktreeId === before.worktreeId)?.presence, "ended");
  assert.equal(end.linkedRow.worktreeId, after.linkedRow.worktreeId);
});

test("G4 ジャンクション経由の登録も共通 Git ディレクトリで同一視する", async t => {
  const { main, root, check } = gitLab(t);
  const alias = join(root, "別名");
  try {
    symlinkSync(main, alias, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("この環境では試験用リンクを作成できません");
  }
  const direct = await check();
  const via = await check({ path: alias });
  assert.equal(via.repositoryId, direct.repositoryId);
  assert.equal(via.mainRow.worktreeId, direct.mainRow.worktreeId);
  assert.equal(via.linkedRow.worktreeId, direct.linkedRow.worktreeId);
});

test("G4 prunable の場所を残し、別の削除済み登録だけを30秒後に終了する", async t => {
  const { main, linked, check, git, root } = gitLab(t);
  const extra = join(root, "別の登録");
  git(main, "worktree", "add", "-q", "--detach", extra);
  const id = (await check()).linkedRow.worktreeId;
  renameSync(extra, join(root, "一時退避"));
  git(main, "worktree", "remove", linked);
  for (const seconds of [1, 30, 31]) {
    const { worktrees } = await check({}, { seconds });
    assert.equal(worktrees.find(row => row.worktreeId === id)?.presence, seconds === 31 ? "ended" : "missing");
    assert.equal(worktrees.find(row => row.path === extra)?.presence, "unavailable");
  }
});

test("G4 移動先を読み取れない間は旧管理先が残る登録を終了しない", async t => {
  const { main, linked, check, git, root } = gitLab(t);
  const id = (await check()).linkedRow.worktreeId;
  const moved = join(root, "移動先");
  git(main, "worktree", "move", linked, moved);
  const offline = join(root, "切断中");
  renameSync(moved, offline);
  for (const seconds of [1, 32]) {
    assert.equal((await check({}, { seconds })).worktrees.find(r => r.worktreeId === id)?.presence, "unavailable");
  }
  renameSync(offline, moved);
  assert.equal((await check({}, { seconds: 33 })).worktrees.find(r => r.path === moved)?.worktreeId, id);
});

test("G4 prunable の継続だけでは登録を終了せず、紛失したパスを別の Git に結合しない", async t => {
  const { main, linked, check, git, root } = gitLab(t);
  const before = (await check()).linkedRow;
  const away = join(root, "移動");
  renameSync(linked, away);
  for (const seconds of [1, 40]) {
    const row = (await check({}, { seconds })).linkedRow;
    assert.equal(row.prunable, true);
    assert.equal(row.endedAt, null);
    assert.equal(row.worktreeId, before.worktreeId);
    assert.equal(row.changes, null);
  }
  mkdirSync(linked);
  git(main, "init", "-q", linked);
  const foreign = (await check({}, { seconds: 80 })).linkedRow;
  assert.notEqual(foreign.presence, "registered");
  assert.equal(foreign.changes, null);
  assert.equal(foreign.endedAt, null);
});
