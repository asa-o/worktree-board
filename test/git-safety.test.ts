import assert from "node:assert/strict";
import { existsSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { history } from "../src/git/database.ts";
import { readGraph } from "../src/git/graph.ts";
import { canonical } from "../src/git/inspect.ts";
import { InspectionError } from "../src/git/model.ts";
import { reader, type Git } from "../src/git/read.ts";
import { scan } from "../src/git/scan.ts";
import { gitLab } from "./git-lab.ts";

function snapshot(...roots: string[]) {
  return roots.map(root => readdirSync(root, { recursive: true, encoding: "utf8" }).sort().map(name => {
    const path = join(root, name);
    const stat = statSync(path, { bigint: true });
    return [name, stat.mtimeNs, stat.isFile() ? readFileSync(path) : null];
  }));
}

test("G5 編集中も対象のファイル・参照・index・設定を変えず、境界外の Git 環境変数を継承しない", async t => {
  const { main, linked, root, git, check, env } = gitLab(t);
  writeFileSync(join(linked, "sample.txt"), "編集中\n");
  git(main, "config", "core.fsmonitor", "false");
  const before = snapshot(main, linked);
  const isolated = reader(10000, {
    ...env, GIT_DIR: join(root, "別"), GIT_INDEX_FILE: join(root, "偽のindex"),
    GIT_WORK_TREE: main, GIT_OPTIONAL_LOCKS: "1", GIT_TRACE: join(root, "trace"),
  });
  const result = await check({}, { git: isolated });
  assert.equal(result.partial, false);
  assert.equal(result.attempts, 1);
  assert.equal(result.linkedRow.changes?.unstaged, 1);
  assert.equal(result.mainRow.changes?.tracked, 0);
  await readGraph(isolated, main, canonical(join(main, ".git")), 0);
  await readGraph(isolated, main, canonical(join(main, ".git")), 0, result.linkedRow);
  assert.deepEqual(snapshot(main, linked), before);
  assert.equal(existsSync(join(root, "trace")), false);

  git(main, "config", "filter.sample.clean", "echo invoked > invoked.txt");
  writeFileSync(join(linked, ".gitattributes"), "*.txt filter=sample\n");
  const guarded = await check();
  assert.equal(guarded.linkedRow.integration.state, "same");
  assert.equal(guarded.linkedRow.changes, null);
  assert.ok(guarded.linkedRow.issues.includes("external_filter"));
  assert.equal(existsSync(join(linked, "invoked.txt")), false);
});

test("G5 先端が変われば再走査し、連続で変わるときだけ保留する", async t => {
  const { linked, git, check, run } = gitLab(t);
  let moves = 0;
  const racing: Git = async (cwd, args, one) => {
    const response = await run(cwd, args, one);
    if (cwd === linked && args.includes("status") && moves > 0) {
      --moves;
      git(linked, "commit", "-qm", "走査中の追加", "--allow-empty");
    }
    return response;
  };
  moves = 1;
  const stable = await check({}, { git: racing });
  assert.equal(stable.attempts, 2);
  assert.equal(stable.partial, false);
  assert.equal(stable.linkedRow.head, git(linked, "rev-parse", "HEAD"));
  assert.equal(stable.linkedRow.integration.state, "candidate");
  moves = 2;
  const changed = await check({}, { git: racing });
  assert.equal(changed.attempts, 2);
  assert.equal(changed.partial, true);
  assert.equal(changed.linkedRow.integration.reason, "unstable");
  assert.equal(changed.linkedRow.changes, null);
  assert.equal(changed.linkedRow.worktreeId, stable.linkedRow.worktreeId);
  assert.equal(changed.mainRow.integration.state, "same");
  assert.equal(changed.mainRow.changes?.tracked, 0);
});

test("G5 一部のタイムアウト・index 更新中・Git の異常終了を成功や履歴外と扱わない", async t => {
  const { main, linked, git, commit, check, run } = gitLab(t);
  const slow: Git = async (cwd, args, one) => {
    if (cwd === linked && args.includes("status")) throw new InspectionError("timeout");
    return run(cwd, args, one);
  };
  const first = await check({}, { git: slow });
  assert.equal(first.partial, true);
  assert.deepEqual(first.linkedRow.issues, ["timeout"]);
  assert.equal(first.linkedRow.changes, null);
  assert.equal(first.linkedRow.integration.state, "same");
  assert.equal(first.mainRow.changes?.tracked, 0);
  commit(linked, "probe.txt");
  const lock = join(git(linked, "rev-parse", "--absolute-git-dir"), "index.lock");
  writeFileSync(lock, "作業中");
  const broken: Git = (cwd, args, one) => {
    if (args.includes("--is-ancestor")) throw new InspectionError("git");
    return run(cwd, args, one);
  };
  const second = await check({}, { git: broken });
  assert.equal(second.linkedRow.changes, null);
  assert.ok(second.linkedRow.issues.includes("index_locked"));
  assert.equal(second.linkedRow.integration.state, "pending");
  assert.equal(second.linkedRow.integration.reason, "git");
  assert.equal(readFileSync(lock, "utf8"), "作業中");
  assert.equal(second.mainRow.path, main);
});

test("G5 管理元の切断中も登録を閉じず、別リポジトリの結果と過去の観測を残す", async t => {
  const { main, root, db, check, git, run, configs } = gitLab(t);
  const first = await check();
  const second = join(root, "別の Git");
  git(main, "init", "-q", "-b", "main", second);
  const offline = join(root, "切断");
  renameSync(main, offline);
  for (const seconds of [1, 60]) {
    const result = await scan(db, configs({}, { path: second }), {
      git: run, now: () => new Date(Date.UTC(2026, 11, 29, 0, 0, seconds)),
    });
    assert.equal(result.partial, true);
    assert.deepEqual(result.repositories[0]!.issues, ["unavailable"]);
    assert.equal(result.repositories[0]!.worktrees.length, 2);
    assert.ok(result.repositories[0]!.worktrees.every(w => w.endedAt === null && w.presence === "unavailable"));
    assert.equal(result.repositories[1]!.worktrees[0]!.integration.reason, "unborn");
  }
  renameSync(offline, main);
  const recovered = await check({}, { seconds: 70 });
  assert.equal(recovered.linkedRow.worktreeId, first.linkedRow.worktreeId);
  assert.equal(history(db, first.linkedRow.worktreeId!).length, 4);
});
