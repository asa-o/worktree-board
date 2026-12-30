import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { basename, join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test } from "node:test";
import { boardVersion, history, openBoard, sequence, StorageError } from "../src/git/database.ts";
import { scan } from "../src/git/scan.ts";
import { gitLab } from "./git-lab.ts";

test("CLI は相対パスの明示設定を読み、DB の再オープン後も走査IDを重複保存しない", t => {
  const { root, main, data, linked, env } = gitLab(t);
  const file = join(data, "試験.sqlite");
  const config = join(root, "試験.json");
  const cli = (...args: string[]) => spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/git/cli.ts"), "--db", file, ...args,
  ], { cwd: data, env, encoding: "utf8", timeout: 30000, windowsHide: true });
  const options = ["--config", config, "--scan-id", "one"];
  const repo = { path: basename(main), name: "サンプル", target: "main" };
  writeFileSync(config, "\uFEFF" + JSON.stringify({ repositories: [repo] }));
  const first = cli(...options, "--json");
  assert.equal(first.status, 0);
  const saved = JSON.parse(first.stdout);
  assert.equal(saved.repositories[0].name, "サンプル");
  assert.equal(saved.repositories[0].worktrees.length, 2);
  writeFileSync(join(linked, "検査用.txt"), "未追跡");
  assert.equal(cli(...options, "--json").stdout, first.stdout);
  const output = cli("--config", config);
  assert.equal(output.status, 0);
  assert.match(output.stdout, /比較先と同じ/);
  assert.match(output.stdout, /未追跡 1/);
  const historic = cli("--history", "--scan-id", "one", "--json");
  assert.deepEqual(JSON.parse(historic.stdout), [saved]);
  const reopened = openBoard(file, true);
  try {
    assert.equal(reopened.prepare("PRAGMA user_version").get()!.user_version, boardVersion);
    assert.equal(reopened.prepare("PRAGMA journal_mode").get()!.journal_mode, "wal");
    assert.equal(reopened.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
    assert.equal(sequence(reopened), 2);
    assert.equal(history(reopened, saved.repositories[0].worktrees[1].worktreeId).length, 2);
    assert.equal(reopened.prepare("SELECT count(*) AS n FROM worktrees").get()!.n, 2);
  } finally { reopened.close(); }
  writeFileSync(config, JSON.stringify({ repositories: [repo, { path: "./切断" }] }));
  assert.equal(cli(...options).status, 1);
  const partial = cli("--config", config, "--json");
  assert.equal(partial.status, 2);
  assert.equal(JSON.parse(partial.stdout).repositories[0].worktrees.length, 2);
  const timeout = cli("--config", config, "--timeout-ms", "1", "--json");
  assert.equal(timeout.status, 2);
  assert.equal(JSON.parse(timeout.stdout).repositories[0].issues[0], "timeout");
});

test("CLI はリポジトリ内に保存先を作らず、不正な設定内容やパスをエラーに含めない", t => {
  const { main, root, linked, env } = gitLab(t);
  const file = join(root, "試験.json");
  writeFileSync(file, JSON.stringify({ repositories: [{ path: main }] }));
  const cli = (db: string) => spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/git/cli.ts"),
    "--config", file, "--db", db, "--json",
  ], { cwd: root, env, encoding: "utf8", windowsHide: true });
  for (const path of [main, linked, join(main, ".git")]) {
    const folder = join(path, "保存先");
    const result = cli(join(folder, "試験.sqlite"));
    assert.equal(result.status, 1);
    assert.equal(existsSync(folder), false);
    assert.ok(!result.stderr.includes(path));
  }
  const db = join(root, "未作成.sqlite");
  writeFileSync(file, '{"secret":"secret-value"');
  const invalid = cli(db);
  assert.equal(invalid.status, 1);
  assert.ok(!invalid.stderr.includes("secret-value"));
  assert.equal(existsSync(db), false);
});

test("初期化時に別用途や将来版の DB を更新しない", t => {
  const { data } = gitLab(t);
  for (const version of [0, boardVersion + 1]) {
    const path = join(data, String(version) + ".sqlite");
    const db = new DatabaseSync(path);
    db.exec("CREATE TABLE other(value TEXT); PRAGMA user_version=" + version);
    db.close();
    const bytes = readFileSync(path);
    assert.throws(() => openBoard(path), StorageError);
    assert.deepEqual(readFileSync(path), bytes);
  }
});

for (const version of [1, 2, 3, 4, 5, 6]) test("版" + version + "の WAL を含む整合した控えを残し、作業場所IDと履歴を維持したまま版7に移行する", async t => {
  const { data, run, configs } = gitLab(t);
  const path = join(data, "旧版.sqlite");
  const old = openBoard(path);
  try {
    const expected = await scan(old, configs({}), { git: run });
    old.exec("DROP TRIGGER restore_place; DROP TABLE place_archives");
    if (version < 6) old.exec("ALTER TABLE bindings DROP COLUMN hook_worktree_id; ALTER TABLE bindings DROP COLUMN target_at");
    if (version < 5) old.exec("DROP INDEX place_links; ALTER TABLE task_worktrees DROP COLUMN archive_digest; ALTER TABLE task_worktrees DROP COLUMN archive_observation_id");
    if (version < 4) old.exec("DROP TABLE memos");
    else old.exec("INSERT INTO memos(id,body,updated_at) VALUES('memo_1','移行前のメモ','2026-12-01')");
    if (version < 3) old.exec("DROP TRIGGER finish_link; DROP INDEX turn_origin; DROP TABLE reports; DROP TABLE task_worktrees; DROP TABLE tasks");
    if (version === 1) old.exec("DROP TABLE bindings; DROP TABLE events; DROP TABLE hook_namespace");
    else {
      const place = expected.repositories[0]!.worktrees[0]!.worktreeId;
      old.prepare(`INSERT INTO events(event_id,source,session_key,ordinal,worktree_id,kind,observed_at,received_at)
        VALUES('evt_1','claude','session_1',1,?,'session.started',?,?)`)
        .run(place, expected.observedAt, expected.observedAt);
      old.prepare(`INSERT INTO bindings(source,session_key,worktree_id,started_at,last_at,ordinal,state)
        VALUES('claude','session_1',?,?,?,1,'idle')`).run(place, expected.observedAt, expected.observedAt);
    }
    old.exec("PRAGMA user_version=" + version);
    const read = openBoard(path, true);
    assert.equal(read.prepare("PRAGMA user_version").get()!.user_version, version);
    read.close();
    const marker = ".v" + version + "-";
    assert.ok(!readdirSync(data).some(file => file.includes(marker)));
    const current = openBoard(path);
    try {
      assert.equal(current.prepare("PRAGMA user_version").get()!.user_version, boardVersion);
      const saved = current.prepare("SELECT worktree_id,state,hook_worktree_id,target_at FROM bindings").get();
      if (version === 1) assert.equal(saved, undefined);
      else assert.deepEqual({ ...saved }, { worktree_id: expected.repositories[0]!.worktrees[0]!.worktreeId,
        state: "idle", hook_worktree_id: null, target_at: null });
      assert.equal(current.prepare("SELECT count(*) n FROM memos").get()!.n, version < 4 ? 0 : 1);
      assert.ok(current.prepare("SELECT archive_observation_id,archive_digest FROM task_worktrees"));
      assert.equal(current.prepare("SELECT count(*) n FROM place_archives").get()!.n, 0);
      assert.deepEqual(history(current), [expected]);
      assert.equal(current.prepare("SELECT count(*) n FROM events").get()!.n, version === 1 ? 0 : 1);
      assert.equal(current.prepare("SELECT count(*) n FROM reports").get()!.n, 0);
    } finally { current.close(); }
    const backups = readdirSync(data).filter(file => file.includes(marker));
    assert.equal(backups.length, 1);
    const backup = openBoard(join(data, backups[0]!), true);
    try {
      assert.equal(backup.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
      assert.equal(backup.prepare("PRAGMA user_version").get()!.user_version, version);
      assert.deepEqual(history(backup), [expected]);
    } finally { backup.close(); }
  } finally { old.close(); }
});

test("統合前に作業場所の保管だけを追加した版5からも保管先を維持して移行する", async t => {
  const { data, run, configs } = gitLab(t);
  const path = join(data, "場所の保管.sqlite");
  const old = openBoard(path);
  const expected = await scan(old, configs({}), { git: run });
  const place = expected.repositories[0]!.worktrees[0]!.worktreeId;
  try {
    old.prepare("INSERT INTO place_archives(worktree_id,archived_at) VALUES(?,?)").run(place, expected.observedAt);
    old.exec("ALTER TABLE bindings DROP COLUMN hook_worktree_id; ALTER TABLE bindings DROP COLUMN target_at");
    old.exec("DROP INDEX place_links; ALTER TABLE task_worktrees DROP COLUMN archive_digest; ALTER TABLE task_worktrees DROP COLUMN archive_observation_id");
    old.exec("PRAGMA user_version=5");
  } finally { old.close(); }
  const current = openBoard(path);
  try {
    assert.equal(current.prepare("PRAGMA user_version").get()!.user_version, boardVersion);
    assert.equal(current.prepare("SELECT worktree_id FROM place_archives").get()!.worktree_id, place);
    assert.ok(current.prepare("SELECT archive_observation_id,archive_digest FROM task_worktrees"));
    assert.ok(current.prepare("SELECT hook_worktree_id,target_at FROM bindings"));
    assert.deepEqual(history(current), [expected]);
    assert.equal(readdirSync(data).filter(file => file.includes(".v5-")).length, 1);
  } finally { current.close(); }
});

test("保存途中の異常は全体をロールバックし、同じ走査IDで再試行できる", async t => {
  const { db, run, configs } = gitLab(t);
  db.exec("CREATE TRIGGER stop BEFORE INSERT ON observations BEGIN SELECT RAISE(ABORT, '試験用中断'); END");
  const attempt = () => scan(db, configs({}), { git: run, scanId: "again" });
  await assert.rejects(attempt(), /試験用中断/);
  assert.equal(sequence(db), 0);
  assert.equal(db.prepare("SELECT count(*) AS n FROM worktrees").get()!.n, 0);
  db.exec("DROP TRIGGER stop");
  assert.equal((await attempt()).partial, false);
  assert.equal(sequence(db), 1);
});

test("設定の旧IDは完全長かつ一意。比較先を任意のリビジョン式にしない", t => {
  const { configs, head } = gitLab(t);
  const mapping = { old: head, mapped: head, source: "試験", confirmedAt: "2026-12-01T00:00:00Z" };
  for (const input of [
    { mappings: [mapping, mapping] }, { mappings: [{ ...mapping, old: head.slice(0, 7) }] },
    { target: "--all" }, { target: "refs/heads/main" }, { target: "main~2" }, { target: "feature..main" },
    { target: "main^" }, { target: "name.lock" }, { parents: { probe: "" } },
  ]) assert.throws(() => configs(input));
});
