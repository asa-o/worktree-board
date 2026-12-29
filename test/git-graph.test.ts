import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { serve } from "../src/board/server.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { sequence } from "../src/git/database.ts";
import { readGraph, type CommitPage } from "../src/git/graph.ts";
import { canonical } from "../src/git/inspect.ts";
import { layoutGraph } from "../src/ui/graph.ts";
import { gitLab } from "./git-lab.ts";

test("Git 履歴は親の順序、複数の参照、注釈タグ、ブランチのない先端を保ち、本文や秘密らしい件名を返さない", async t => {
  const { git, main, linked, commit, head, run } = gitLab(t);
  const topic = commit(linked, "地図.txt", "地図を追加");
  const base = commit(main, "日付.txt", "日付を表示");
  git(main, "merge", "--no-ff", "probe", "-m", "地図を統合", "-m", "本文は非公開");
  const tip = git(main, "rev-parse", "HEAD");
  git(main, "branch", "feature/a,b");
  git(main, "update-ref", "refs/remotes/origin/main", tip);
  git(main, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(main, "tag", "-a", "v1", "-m", "注釈は非公開");
  git(main, "tag", "v0", head);
  git(linked, "switch", "--detach", "-q");
  const detached = commit(linked, "一時.txt", "password=sample-example");
  const result = await readGraph(run, main, canonical(join(main, ".git")), 0);
  assert.equal(result.shallow, false);
  assert.equal(result.more, false);
  assert.equal(result.commits.length, 5);
  const find = (id: string) => result.commits.find(c => c.id === id)!;
  assert.deepEqual(find(tip).parents, [base, topic]);
  assert.equal(find(tip).author, "Board");
  assert.equal(find(tip).subject, "地図を統合");
  assert.deepEqual(find(tip).refs, [
    { kind: "branch", name: "feature/a,b" }, { kind: "branch", name: "main" },
    { kind: "remote", name: "origin/main" }, { kind: "tag", name: "v1" },
  ]);
  assert.deepEqual(find(topic).refs, [{ kind: "branch", name: "probe" }]);
  assert.deepEqual(find(head).refs, [{ kind: "tag", name: "v0" }]);
  assert.deepEqual(find(head).parents, []);
  assert.deepEqual(find(detached).refs, [{ kind: "detached", name: "detached HEAD" }]);
  assert.equal(find(detached).subject, null);
  assert.doesNotMatch(JSON.stringify(result), /example.invalid|非公開|password|sample-example/);
  for (const [i, row] of result.commits.entries()) {
    for (const parent of row.parents) assert.ok(result.commits.indexOf(find(parent)) > i);
  }
});

test("履歴 API は登録中の対象のみ100件ずつ返し、ページ境界で変更を検出できる", async t => {
  const { db, main, git, head, run, env, configs } = gitLab(t);
  // 一時リポジトリに空コミットをまとめて作成する。
  const input = Array.from({ length: 102 }, (_, i) => [
    "commit refs/heads/history", "committer Board <board@example.invalid> " + (1760000000 + i) + " +0900",
    "data 4", "test", ...(!i ? ["from " + head] : []), "",
  ].join("\n")).join("\n");
  execFileSync("git", ["fast-import", "--quiet"], { cwd: main, env, input, windowsHide: true });
  const config = settings();
  config.save(configs({}));
  const service = boardService(db, config, run);
  await service.rescan({});
  const id = service.list(false).projects[0]!.id;
  const server = await serve(service, 0, new Map());
  t.after(() => server.close());
  const url = server.origin + "/api/repositories/" + id + "/commits";
  const headers = { authorization: "Bearer " + server.token };
  const page = async (suffix = "") => (await fetch(url + suffix, { headers })).json() as Promise<CommitPage>;
  assert.equal((await fetch(url)).status, 401);
  for (const query of ["?path=other", "?offset=-1", "?offset=10&branch=main", "?offset=--all"]) {
    assert.equal((await fetch(url + query, { headers })).status, 404);
  }
  assert.equal((await fetch(url.replace(id, "repo_missing"), { headers })).status, 404);
  const before = sequence(db);
  const first = await page();
  const last = await page("?offset=100");
  assert.equal(first.more, true);
  assert.equal(last.more, false);
  assert.equal(first.commits.length, 100);
  assert.equal(last.commits.length, 3);
  assert.equal(first.version, last.version);
  assert.equal(first.commits.at(-1)?.parents[0], last.commits[0]?.id);
  assert.equal(new Set([...first.commits, ...last.commits].map(c => c.id)).size, 103);
  git(main, "branch", "added");
  assert.notEqual((await page()).version, first.version);
  assert.equal(sequence(db), before);
  await service.configure(id, { monitoring: false });
  assert.equal((await fetch(url, { headers })).status, 404);
});

test("空の Git と取得失敗を区別し、管理先の相違と取得中の参照変更を拒否する", async t => {
  const { main, linked, git, root, run } = gitLab(t);
  const empty = join(root, "空");
  git(main, "init", "-q", "-b", "main", empty);
  const common = canonical(join(empty, ".git"));
  assert.deepEqual((await readGraph(run, empty, common, 0)).commits, []);
  await assert.rejects(readGraph(run, main, common, 0), { issue: "different_repository" });
  await assert.rejects(readGraph(async (cwd, args) => {
    const value = await run(cwd, args);
    if (args.includes("log")) git(linked, "branch", "changed");
    return value;
  }, main, canonical(join(main, ".git")), 0), { issue: "unstable" });
});

test("履歴ツリーは第1親の縦線、別の親への分岐、合流、独立した先端と続きの縦線を描く", () => {
  const commits = [
    { id: "merge", parents: ["left", "right"] },
    { id: "right", parents: ["base"] },
    { id: "left", parents: ["base"] },
    { id: "base", parents: [] },
    { id: "other", parents: ["pending"] },
  ];
  const { nodes, paths, height } = layoutGraph(commits);
  assert.deepEqual(nodes.map(n => n.x), [14, 26, 14, 14, 14]);
  assert.equal(nodes[0]!.color, nodes[2]!.color);
  assert.notEqual(nodes[0]!.color, nodes[1]!.color);
  assert.equal(nodes[0]!.color, nodes[3]!.color);
  assert.ok(paths.some(p => p.d === "M14 13V65"));
  assert.ok(paths.some(p => p.d === "M26 39V78"));
  assert.equal(paths.filter(p => p.d.includes("C")).length, 2);
  assert.ok(paths.some(p => p.d === "M14 117V" + height));
  assert.deepEqual(layoutGraph(commits.slice(0, 2)).nodes, nodes.slice(0, 2));
});
