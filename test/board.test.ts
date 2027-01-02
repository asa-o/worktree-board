import assert from "node:assert/strict";
import { mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { request } from "node:http";
import { join, relative } from "node:path";
import { test } from "node:test";
import { serve } from "../src/board/server.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { sequence } from "../src/git/database.ts";
import { activitySource, attention, comparisonLabel, concern, included, initial, isMain, latest, select } from "../src/ui/view.ts";
import { keyword, samples } from "./board-fixture.ts";
import { gitLab } from "./git-lab.ts";

test("Firebase の起動情報は指定した PC 画面だけで交換し、外部サイトには API を開放しない", async t => {
  const hosting = "https://board.example.com";
  const files = new Map([["/", { type: "text/html", body: Buffer.from("test") }]]);
  const server = await serve(samples(t), 0, files, undefined, hosting);
  t.after(server.close);
  const { origin, launch, token } = server;
  const url = new URL(launch);
  assert.equal(url.origin, hosting);
  assert.equal(url.search, "");
  assert.ok(!launch.includes(token));
  const [port, invitation] = url.hash.slice(4).split(".");
  assert.equal(port, new URL(origin).port);
  const frame = await fetch(origin + "/pc");
  assert.ok(frame.headers.get("Content-Security-Policy")?.includes("frame-ancestors " + hosting + ";"));
  const direct = await fetch(origin);
  assert.ok(direct.headers.get("Content-Security-Policy")?.includes("frame-ancestors 'none'"));
  for (const response of [frame, direct]) assert.equal(response.headers.get("Referrer-Policy"), "same-origin");
  const connect = (from: string, value: string, site = "same-origin") => fetch(origin + "/pc/connect", {
    method: "POST", headers: { origin: from, "Sec-Fetch-Site": site, authorization: "Bearer " + value },
  });
  assert.equal((await connect(hosting, invitation!)).status, 403);
  assert.equal((await connect("null", invitation!)).status, 403);
  assert.equal((await connect(origin, invitation!, "cross-site")).status, 404);
  const rejected = await connect(origin, "invalid");
  assert.equal(rejected.status, 401);
  assert.deepEqual(await rejected.json(), { hosting });
  assert.equal((await fetch(origin + "/api/overview", { headers: { authorization: "Bearer " + invitation } })).status, 401);
  assert.equal((await fetch(origin + "/api/sharing", { headers: { origin: hosting, authorization: "Bearer " + token } })).status, 403);
  assert.deepEqual(await (await connect(origin, invitation!)).json(), { token, hosting });
  const debug = await serve(samples(t), 0, files);
  t.after(debug.close);
  assert.equal(new URL(debug.launch).origin, debug.origin);
  assert.equal((await fetch(debug.origin + "/pc")).status, 404);
});

test("U1 メイン4件と追加100件から件名、枝、パス、IDを検索し、分類件数を照合できる", t => {
  const service = samples(t);
  const current = service.list(false);
  const all = select(current, initial);
  assert.equal(all.rows.length, 104);
  assert.equal(new Set(all.rows.map(row => row.id)).size, 104);
  assert.equal(select(current, { ...initial, scope: "追加のみ" }).rows.length, 100);
  const mains = select(current, { ...initial, scope: "メインのみ" });
  assert.deepEqual(mains.counts, [4, 0, 0, 0, 0, 0]);
  assert.equal(mains.all, 4);
  assert.deepEqual([...mains.projectCounts.values()], [1, 1, 1, 1]);
  assert.deepEqual(select(current, { ...initial, query: "メイン 基準ブランチ" }).rows, mains.rows);
  assert.equal(select(current, { ...initial, query: "比較先と同じ" }).rows.length, 20);
  assert.equal(select(current, { ...initial, scope: "メインのみ", target: "develop" }).rows.length, 1);
  assert.equal(select(current, { ...initial, scope: "メインのみ", change: "変更あり" }).rows.length, 1);
  assert.equal(all.counts[4], 40);
  assert.equal(all.counts[2], 0);
  const match = select(current, { ...initial, query: keyword });
  assert.equal(match.rows.length, 1);
  const row = match.rows[0]!;
  assert.equal(match.projectCounts.get(row.projectId), 1);
  const s = row.snapshot;
  assert.equal(s.target, "main");
  assert.equal(s.integration.reason, "different");
  assert.equal(s.changes?.untracked, 1);
  for (const query of [s.branch!.toUpperCase(), s.head!, s.path, row.id, "音声　" + keyword]) {
    assert.equal(select(current, { ...initial, query }).rows[0]!.id, row.id);
  }
  const filtered = select(current, { ...initial, project: row.projectId, target: "main" });
  assert.equal(filtered.rows.length, 26);
  for (const category of ["すべて", "要確認", "履歴内"] as const) {
    const view = select(current, { ...initial, project: row.projectId, change: "変更あり", category });
    assert.equal(view.rows.length, view.counts[category === "すべて" ? 0 : category === "要確認" ? 1 : 4]);
  }
  const past = service.list(true);
  assert.equal(past.rows.length, 1);
  assert.equal(past.rows[0]!.snapshot.integration.state, "included");
  assert.equal(past.rows[0]!.archived, "ended");
  assert.equal(service.detail(past.rows[0]!.id).events.length, 3);
});

test("最終活動は初回の先端日時を使い、再取得や比較先の更新では動かず、作業場所の変化で進む", async t => {
  const { main, linked, db, configs, run, commit } = gitLab(t);
  const config = settings();
  config.save(configs({}));
  let now = Date.now() + 60_000;
  const service = boardService(db, config, run, { now: () => now });
  const rescan = async () => {
    now += 60_000;
    await service.rescan({});
    return service.list(false).rows.find(row => row.snapshot.path === linked)!;
  };
  const first = await rescan();
  const at = first.snapshot.committedAt!;
  assert.ok(at);
  assert.equal(latest(first), at);
  assert.equal(activitySource(first, at), "先端のコミット");
  commit(main, "比較先.txt");
  const updated = await rescan();
  assert.notEqual(updated.snapshot.observedAt, first.snapshot.observedAt);
  assert.notEqual(updated.snapshot.targetHead, first.snapshot.targetHead);
  assert.equal(latest(updated), at);
  writeFileSync(join(linked, "追加.txt"), "新規");
  const modified = await rescan();
  assert.equal(latest(modified), new Date(now).toISOString());
  assert.equal(activitySource(modified, latest(modified)!), "Git の変化を検出");
  assert.equal(latest(await rescan()), latest(modified));
  commit(linked, "追加.txt");
  assert.equal(latest(await rescan()), new Date(now).toISOString());
});

test("要確認の順位と最終活動順を区別し、日時不明は末尾、保管済みは終了日時を使う", t => {
  const service = samples(t, true);
  const board = service.list(false);
  const ranked = select(board, initial).rows;
  const ranks = ranked.map(row => concern(row)[0]);
  assert.deepEqual(ranks, ranks.toSorted((a, b) => a - b));
  assert.deepEqual([...new Set(ranks)], [1, 2, 3, 4, 5]);
  const conflict = ranked[0]!;
  const unknown = ranked.find(row => !row.snapshot.committedAt && !row.sessions.length && !row.progress)!;
  assert.equal(latest(unknown), undefined);
  assert.equal(latest(conflict), conflict.sessions[0]?.at);
  const reported = ranked.find(row => row.progress?.task?.title === "訪問日の地図ラベル")!;
  assert.equal(latest(reported), reported.progress!.task!.reportedAt);
  const recent = { ...unknown, snapshot: { ...unknown.snapshot, gitChangedAt: board.observedAt } };
  const subset = { ...board, rows: [reported, conflict, recent] };
  assert.deepEqual(select(subset, initial).rows, [conflict, reported, recent]);
  assert.deepEqual(select(subset, { ...initial, order: "最終活動順" }).rows, [recent, conflict, reported]);
  assert.equal(latest(select(board, { ...initial, order: "最終活動順" }).rows.at(-1)!), undefined);
  const history = service.list(true).rows[0]!;
  assert.equal(latest(history), history.endedAt);
});

test("メインの場所、比較先のブランチ、同じ先端の別ブランチを区別する", async t => {
  const { main, linked, db, configs, run, git } = gitLab(t);
  const config = settings();
  config.save(configs({ path: linked }));
  const service = boardService(db, config, run);
  await service.rescan({});
  const place = () => select(service.list(false), { ...initial, scope: "メインのみ" }).rows[0]!;
  const first = place();
  assert.equal(first.snapshot.path, main);
  assert.equal(comparisonLabel(first.snapshot), "基準ブランチ");
  assert.equal(included(first.snapshot), false);
  git(main, "switch", "-qc", "feature/test");
  git(linked, "switch", "-q", "main");
  await service.rescan({});
  const switched = place();
  assert.equal(switched.id, first.id);
  assert.equal(switched.snapshot.branch, "feature/test");
  assert.equal(comparisonLabel(switched.snapshot), "比較先と同じ");
  const target = service.list(false).rows.find(r => r.snapshot.path === linked)!.snapshot;
  assert.equal(isMain(target), false);
  assert.equal(comparisonLabel(target), "基準ブランチ");
  assert.deepEqual(select(service.list(false), { ...initial, category: "履歴内" }).rows, [switched]);

  git(main, "switch", "--detach", "-q");
  await service.rescan({});
  assert.equal(place().snapshot.detached, true);
  assert.equal(included(place().snapshot), true);
  await service.configure(first.projectId, { target: null });
  assert.equal(comparisonLabel(place().snapshot), "判定保留");
  assert.equal(attention(place().snapshot), "比較先未設定");
});

test("ループバックの API は認証・Host・Origin・JSON・登録IDを検査し、本体や入力をエラーに含めない", async t => {
  const service = samples(t);
  const server = await serve(service, 0, new Map());
  const { origin, token } = server;
  try {
    const path = origin + "/api/overview";
    const headers = { authorization: "Bearer " + token };
    assert.equal((await fetch(path)).status, 401);
    assert.equal((await fetch(origin + "/api/events")).status, 401);
    assert.equal((await fetch(path, { headers: { ...headers, origin: "https://example.invalid" } })).status, 403);
    const status = await new Promise<number | undefined>((resolve, reject) =>
      request(path, { headers: { ...headers, host: "example.invalid" } }, response => {
        response.resume();
        resolve(response.statusCode);
      }).on("error", reject).end());
    assert.equal(status, 403);
    const list = await fetch(path, { headers });
    assert.equal(list.headers.get("cache-control"), "no-store");
    const data = await list.json();
    assert.equal(data.totals.history, 1);
    assert.ok(!("adminDir" in data.rows[0].snapshot));
    assert.equal((await fetch(origin + "/api/history", { headers })).status, 200);
    assert.equal((await fetch(origin + "/api/diagnostics", { headers })).status, 200);
    assert.equal((await fetch(origin + "/api/worktrees/" + data.rows[0].id, { headers })).status, 200);
    assert.equal((await fetch(origin + "/api/worktrees/no", { headers })).status, 404);
    assert.equal((await fetch(origin + "/api/rescan", { method: "POST", headers })).status, 403);
    assert.equal((await fetch(origin + "/api/rescan", { method: "POST", headers: { ...headers, origin } })).status, 415);
    const post = (body: string) => fetch(origin + "/api/rescan", {
      method: "POST", headers: { ...headers, origin, "Content-Type": "application/json" }, body,
    });
    for (const body of ["{", '{"path":"secret-value"}', '{"command":"secret-value"}']) {
      const result = await post(body);
      assert.equal(result.status, 400);
      assert.ok(!(await result.text()).includes("secret-value"));
    }
    assert.equal((await post("a".repeat(20000))).status, 413);
    assert.equal((await post('{"repositoryId":"repo_unknown"}')).status, 404);
    assert.equal(service.diagnostics().sequence, 3);
  } finally { await server.close(); }
});

test("フォルダ選択は本人の空の POST だけで開き、多重起動、パス指定、エラーの流出を防ぐ", async t => {
  const { main, db, run } = gitLab(t);
  const picked = Promise.withResolvers<string>();
  const started = Promise.withResolvers<void>();
  let calls = 0;
  const service = boardService(db, settings(), run, { pickFolder: async () => {
    if (++calls === 1) { started.resolve(); return picked.promise; }
    if (calls === 2) return null;
    if (calls === 3) return "//example.invalid/share";
    throw new Error("secret-example");
  } });
  const server = await serve(service, 0, new Map());
  t.after(() => server.close());
  const url = server.origin + "/api/folder";
  const headers = { origin: server.origin, authorization: "Bearer " + server.token, "Content-Type": "application/json" };
  const post = (body = "{}") => fetch(url, { method: "POST", headers, body });
  assert.equal((await fetch(url, { headers })).status, 404);
  assert.equal((await fetch(url, { method: "POST", headers: { origin: server.origin } })).status, 401);
  assert.equal((await fetch(url, { method: "POST", headers: { ...headers, origin: "https://example.invalid" } })).status, 403);
  assert.equal((await post('{"path":"example"}')).status, 400);
  assert.equal(calls, 0);
  const request = post();
  await started.promise;
  assert.equal((await post()).status, 409);
  picked.resolve(main);
  assert.deepEqual(await (await request).json(), { path: main });
  assert.deepEqual(await (await post()).json(), { path: null });
  assert.equal((await post()).status, 503);
  assert.doesNotMatch(await (await post()).text(), /secret-example/);
  assert.equal(service.list(false).projects.length, 0);
});

test("登録・重複防止・比較先・再取得・監視停止と履歴を再起動後も維持する", async t => {
  const { main, linked, data, db, run, git, commit } = gitLab(t);
  const file = join(data, "設定.json");
  const service = boardService(db, settings(file), run);
  assert.equal(service.list(false).rows.length, 0);
  await assert.rejects(service.configure(null, { path: "相対パス" }));
  await assert.rejects(service.configure(null, { path: data }));
  await service.configure(null, { path: main, name: "試験" });
  const project = service.list(false).projects[0]!;
  assert.equal(project.target, null);
  assert.equal(service.list(false).rows[1]?.snapshot.integration.reason, "no_target");
  await assert.rejects(service.configure(null, { path: linked }), /すでに登録/);
  await assert.rejects(service.configure(project.id, { target: "--all" }));
  await service.configure(project.id, { target: "main", name: "新しい名前" });
  const row = service.list(false).rows.find(r => !r.snapshot.main)!;
  assert.equal(row.snapshot.integration.state, "same");
  git(main, "branch", "base");
  commit(linked, "機能.txt", "場所の検索");
  writeFileSync(join(linked, "未追跡"), "");
  await service.configure(project.id, { worktreeId: row.id, target: "base" });
  const updated = service.detail(row.id);
  assert.equal(updated.row.snapshot.target, "base");
  assert.equal(updated.row.snapshot.base?.target, "main");
  assert.equal(updated.row.snapshot.base.integration.state, "outside");
  assert.equal(updated.row.snapshot.changes?.untracked, 1);
  assert.equal(updated.row.snapshot.subject, "試験 場所の検索");
  assert.ok(updated.row.snapshot.committedAt);
  assert.equal(settings(file).repositories[0]?.worktreeParents[row.snapshot.worktreeId!], "base");
  await service.configure(project.id, { worktreeId: row.id, target: null });
  await service.rescan({ repositoryId: project.id });
  assert.equal(service.detail(row.id).row.snapshot.target, "main");
  await service.configure(project.id, { monitoring: false });
  const reopened = boardService(db, settings(file), run);
  assert.equal(reopened.list(false).rows.length, 0);
  assert.equal(reopened.list(true).rows.length, 2);
  assert.equal(reopened.detail(row.id).row.archived, "stopped");
  await assert.rejects(reopened.rescan({ repositoryId: project.id }));
  await reopened.configure(null, { path: main, target: "main" });
  assert.equal(reopened.detail(row.id).row.archived, null);
  assert.equal(reopened.list(true).rows.length, 0);
});

test("移動前のフォルダがなくても登録先を変更し、メモ、場所別設定、観測履歴を維持する", async t => {
  const { main, linked, root, data, db, run, git, configs, head } = gitLab(t);
  const file = join(data, "設定.json");
  const config = settings(file);
  const original = configs({ localOnly: true, parents: { probe: "main" },
    mappings: [{ old: "1".repeat(40), mapped: head, source: "試験", confirmedAt: new Date().toISOString() }] });
  config.save(original);
  const service = boardService(db, config, run);
  await service.rescan({});
  const { projects: [project], rows } = service.list(false);
  const id = project!.id;
  const primary = rows.find(r => r.snapshot.main)!;
  const extra = rows.find(r => !r.snapshot.main)!;
  await service.configure(id, { worktreeId: extra.id, target: "probe" });
  const memos = service.memos.change(id, { action: "add", body: "移動前のメモ" });
  const moved = join(root, "移動後の 手帳");
  renameSync(main, moved);
  await service.rescan({});
  assert.equal(service.detail(primary.id).row.snapshot.presence, "unavailable");
  git(moved, "worktree", "repair", linked);
  const before = readFileSync(join(moved, ".git", "config"));
  await service.configure(id, { path: moved, name: "手帳", target: "probe", localOnly: true }, false);
  assert.deepEqual(service.list(false).projects.map(p => [p.id, p.path, p.monitoring]), [[id, moved, true]]);
  await service.idle();
  const saved = settings(file);
  assert.deepEqual(saved.repositories, [{ ...original[0], path: moved, name: "手帳", target: "probe",
    worktreeParents: { [extra.id]: "probe" } }]);
  const reopened = boardService(db, saved, run);
  assert.equal(reopened.list(false).rows.length, 2);
  assert.deepEqual(reopened.memos.list(id), memos);
  assert.equal(reopened.detail(primary.id).row.snapshot.path, moved);
  assert.equal(reopened.detail(extra.id).row.snapshot.presence, "registered");
  assert.equal(reopened.detail(extra.id).row.snapshot.target, "probe");
  assert.equal(db.prepare("SELECT json_extract(payload,'$.path') AS path FROM observations WHERE worktree_id=? ORDER BY id LIMIT 1")
    .get(primary.id)!.path, main);
  assert.deepEqual(readFileSync(join(moved, ".git", "config")), before);
});

test("移動先の誤り、重複、設定の外部変更で登録先と管理情報を変更しない", async t => {
  const { main, data, db, run, git, root, cwd } = gitLab(t);
  const file = join(data, "設定.json");
  const service = boardService(db, settings(file), run);
  await service.configure(null, { path: main, target: "main" });
  const id = service.list(false).projects[0]!.id;
  const other = join(root, "別の登録");
  mkdirSync(other);
  git(other, "init", "-q");
  for (const path of ["", "相対", data, cwd, join(root, "存在しない")]) {
    await assert.rejects(service.configure(id, { path }));
  }
  await assert.rejects(service.configure(id, { path: other }), /同じリポジトリか確認/);
  await service.configure(null, { path: other });
  await assert.rejects(service.configure(id, { path: other }), /すでに登録/);
  const registrations = () => [db.prepare("SELECT * FROM repositories").all(), db.prepare("SELECT * FROM worktrees").all()];
  const before = registrations();
  const moved = join(root, "別の場所");
  renameSync(main, moved);
  writeFileSync(file, readFileSync(file, "utf8") + " ");
  await assert.rejects(service.configure(id, { path: moved }), /設定ファイルが変更/);
  assert.deepEqual(registrations(), before);
  assert.equal(settings(file).repositories[0]!.path, main);
  assert.equal(service.list(false).projects.find(p => p.id === id)!.path, main);
});

test("管理フォルダの実体が変わっても最後の先端を照合し、初回走査に失敗した登録も修正できる", async t => {
  const { main, root, db, git, configs, run, commit } = gitLab(t);
  const config = settings();
  config.save(configs({ path: join(root, "未作成") }));
  const service = boardService(db, config, run);
  await service.rescan({});
  await service.configure(service.list(false).projects[0]!.id, { path: main });
  const row = service.list(false).rows.find(r => r.snapshot.main)!;
  const path = join(root, "複製");
  git(root, "clone", "-q", "--no-local", main, path);
  const head = commit(path, "新規.txt");
  await service.configure(row.projectId, { path });
  assert.equal(service.detail(row.id).row.snapshot.head, head);
  assert.equal(service.detail(row.id).row.snapshot.target, "main");
  assert.equal(service.list(false).projects.length, 1);
});

test("登録終了前の判定・変更数を保存し、現在の比較先と再照合しても履歴を書き換えない", async t => {
  const { main, linked, check, git, db, configs, run, commit } = gitLab(t);
  commit(linked, "作業.txt", "長い検索条件");
  writeFileSync(join(linked, "未追跡"), "試験");
  const { linkedRow } = await check();
  const id = linkedRow.worktreeId!;
  git(main, "worktree", "remove", "--force", linked);
  await check({}, { seconds: 5 });
  await check({}, { seconds: 35 });
  git(main, "merge", "--ff-only", "probe");
  const config = settings();
  config.save(configs({}));
  const service = boardService(db, config, run);
  const past = select(service.list(true), { ...initial, query: "長い検索条件" });
  assert.equal(past.rows.length, 1);
  const row = past.rows[0]!;
  assert.equal(row.snapshot.changes?.untracked, 1);
  assert.equal(row.snapshot.integration.state, "outside");
  assert.equal(row.endedAt, "2026-12-29T00:00:35.000Z");
  assert.equal((await service.recheck(id)).integration.state, "same");
  assert.deepEqual(service.detail(id).row, row);
  assert.equal(sequence(db), 3);
});

test("U2 連続する再取得をまとめて通知し、一部失敗を前回の成功のままにしない", async t => {
  const { main, db, configs, run, root } = gitLab(t);
  const config = settings();
  config.save(configs({}, { path: join(root, "架空") }));
  const service = boardService(db, config, run);
  const statuses: boolean[] = [];
  service.changes.on("change", () => statuses.push(service.diagnostics().scanning));
  await Promise.all([service.rescan({}), service.rescan({}), service.rescan({})]);
  const before = service.list(false);
  assert.equal(before.sequence, 3); // 初回の登録一覧に続き、2回の走査が確定する。
  assert.ok(before.partial);
  assert.equal(before.rows.length, 2);
  assert.ok(statuses[0] && !statuses.at(-1));
  const id = before.rows[0]!.projectId;
  renameSync(main, join(root, "退避"));
  await service.rescan({ repositoryId: id });
  const after = service.list(false);
  assert.equal(after.rows.length, 2);
  assert.ok(after.rows.every(row => row.snapshot.integration.state === "pending" && !row.snapshot.changes));
  assert.ok(after.projects.some(project => project.id === id && project.issues.includes("unavailable")));
});

test("設定の外部変更、リポジトリ内の保存先と秘密らしい件名を保護する", async t => {
  const { main, linked, data, commit, check, configs } = gitLab(t);
  const file = join(data, "設定.json");
  const config = settings(file);
  writeFileSync(file, "別の内容");
  assert.throws(() => config.save(configs({})), /変更されました/);
  assert.equal(readFileSync(file, "utf8"), "別の内容");
  assert.throws(() => settings(join(main, "設定.json")));
  commit(linked, "test.txt", "password=sample-value");
  const { linkedRow } = await check();
  assert.equal(linkedRow.subject, null);
});

test("段階1の相対パスと親設定を維持し、共通 Git の重複を表示して解除できる", async t => {
  const { main, linked, data, db, run } = gitLab(t);
  const file = join(data, "試験.json");
  const path = relative(data, main);
  const parents = { probe: "main" };
  writeFileSync(file, JSON.stringify({ repositories: [{ path, parents }, { path: linked }] }));
  const service = boardService(db, settings(file), run);
  await service.rescan({});
  const result = service.list(false);
  assert.ok(result.partial);
  assert.equal(result.rows.length, 2);
  const duplicate = result.projects.find(p => p.issues.includes("duplicate"))!;
  await assert.rejects(service.configure(duplicate.id, { target: "probe" }), /重複登録/);
  await service.configure(duplicate.id, { monitoring: false });
  assert.equal(service.list(false).projects.length, 1);
  assert.equal(service.list(false).partial, false);
  const stored = JSON.parse(readFileSync(file, "utf8")).repositories;
  assert.equal(stored.length, 1);
  assert.equal(stored[0].path, path);
  assert.deepEqual(stored[0].parents, parents);
});
