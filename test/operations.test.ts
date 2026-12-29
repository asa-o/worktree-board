import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, readdirSync, statSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { loadCatalog, publish } from "../src/activity/files.ts";
import { receive } from "../src/activity/receive.ts";
import { day } from "../src/board/maintenance.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { history, lockWriter, openBoard } from "../src/git/database.ts";
import { scan } from "../src/git/scan.ts";
import { invoke } from "../src/progress/channel.ts";
import { applyReport } from "../src/progress/store.ts";
import { gitLab } from "./git-lab.ts";

test("同じ DB の二重起動を防ぎ、利用中の履歴参照と終了後の書き込み再開を許可する", t => {
  const { data } = gitLab(t);
  const file = join(data, "試験.sqlite");
  using db = openBoard(file);
  {
    using writer = lockWriter(file);
    assert.throws(() => lockWriter(file), /使用中/);
    using read = openBoard(file, true);
    assert.deepEqual(history(read), []);
  }
  using next = lockWriter(file);
  assert.ok(next?.isTransaction);
});

test("D1 両製品の架空の秘密と対象外の場所をフック出力・受信箱・DB・API に残さない", async t => {
  const { data, main, cwd, root, run, configs, env } = gitLab(t);
  const file = join(data, "試験.sqlite");
  const hooks = file + ".hooks";
  const config = settings(file + ".json");
  config.save(configs({}));
  using db = openBoard(file);
  const service = boardService(db, config, run, { root: hooks });
  await service.rescan({});
  const secret = "secret=only-for-the-test";
  const external = join(root, "対象外の秘密");
  mkdirSync(external);
  const markers = [secret, "対象外の秘密", "非公開セッション"];
  const check = (text: string) => assert.ok(markers.every(m => !text.includes(m)));
  function inspect() {
    for (const entry of readdirSync(data, { recursive: true, withFileTypes: true })) {
      if (entry.isFile()) check(readFileSync(join(entry.parentPath, entry.name), "utf8"));
    }
  }
  for (const product of ["claude", "codex"]) {
    for (const path of [external, cwd, main]) {
      const raw = { hook_event_name: "UserPromptSubmit", session_id: "非公開セッション", cwd: path,
        prompt: secret, last_assistant_message: secret, tool_input: { key: secret }, tool_response: secret };
      const result = spawnSync(process.execPath, [join(import.meta.dirname, "../src/activity/hook.ts"), product, hooks],
        { env, cwd, input: JSON.stringify(raw), encoding: "utf8", windowsHide: true, timeout: 5000 });
      assert.equal(result.status, 0);
      assert.equal(result.stderr.length, 0);
      check(result.stdout);
      assert.equal(!!result.stdout, path !== external);
      inspect();
    }
  }
  service.tick();
  const board = service.list(false);
  check(JSON.stringify([board, service.list(true), board.rows.map(row => service.detail(row.id))]));
  assert.equal(db.prepare("SELECT count(*) n FROM events").get()!.n, 4);
  db.exec("PRAGMA wal_checkpoint(TRUNCATE)");
  inspect();
});

test("初回はブランチと先端を先に表示し、詳細が確定するまで変更数と場所IDを割り当てない", async t => {
  const { db, run, configs, head } = gitLab(t);
  const config = settings();
  config.save(configs({}));
  const service = boardService(db, config, run);
  let seen = false;
  service.changes.on("change", () => {
    const row = service.list(false).rows.find(r => r.snapshot.branch === "probe");
    if (!row || row.snapshot.integration.reason !== "inspecting") return;
    seen = true;
    assert.equal(row.snapshot.head, head);
    assert.equal(row.snapshot.changes, null);
    assert.equal(row.snapshot.worktreeId, null);
    assert.equal(history(db).length, 0);
  });
  await service.rescan({});
  assert.ok(seen);
  assert.ok(service.list(false).rows.every(r => r.snapshot.changes && r.snapshot.worktreeId));
});

test("保持期間は再起動後も有効。期限切れの通知と診断を整理しても稼働の最終状態・作業・報告を残す", async t => {
  const { data, db, run, configs, cwd, head } = gitLab(t);
  const root = join(data, "受信");
  const file = join(data, "設定.json");
  const config = settings(file);
  config.save(configs({}));
  let time = Date.now();
  const service = boardService(db, config, run, { root, now: () => time });
  assert.deepEqual(service.diagnostics().retention, { events: 30, diagnostics: 7 });
  await service.rescan({});
  const event = await receive(root, "claude", { hook_event_name: "SessionStart", cwd, session_id: "1" });
  assert.ok(event);
  const diagnostic = join(root, "diagnostics", "claude.json");
  publish(diagnostic, { issue: "write", at: new Date(time).toISOString() });
  service.tick();
  const id = event.worktreeId;
  applyReport(db, "codex", { requestId: "req_a", title: "色を調整", stage: "done",
    expectedRevision: 0, worktreeId: id, head, create: true }, new Date(time).toISOString(), head);
  assert.throws(() => service.keep({ events: 0, diagnostics: 1 }));
  service.keep({ events: 2, diagnostics: 1 });
  await service.close();
  const next = boardService(db, settings(file), run, { root, now: () => time });
  assert.deepEqual(next.diagnostics().retention, { events: 2, diagnostics: 1 });
  time += day + 10;
  next.tick();
  await next.idle();
  assert.equal(existsSync(diagnostic), false);
  assert.equal(next.detail(id).activity.length, 1);
  time += day;
  next.tick();
  await next.idle();
  const detail = next.detail(id);
  assert.equal(detail.activity.length, 0);
  assert.equal(detail.row.sessions[0]!.state, "stale");
  assert.equal(detail.row.progress?.task?.title, "色を調整");
  assert.equal(detail.reports.length, 1);
  assert.equal(next.list(true).rows.length, 1);
  await next.close();
});

test("D1 削除確定前の強制終了では全件を維持し、確定直後の強制終了では残りだけを整理する", async t => {
  const lab = gitLab(t);
  const file = join(lab.data, "強制終了.sqlite");
  const root = file + ".hooks";
  const folder = join(root, "inbox");
  const cache = join(root, "cursors");
  const config = settings();
  config.save(lab.configs({}));
  using db = openBoard(file);
  const service = boardService(db, config, lab.run, { root });
  await service.rescan({});
  const id = service.list(false).projects[0]!.id;
  for (const session_id of ["一", "二"]) {
    assert.ok(await receive(root, "codex", { cwd: lab.cwd, session_id, hook_event_name: "SessionStart" }));
  }
  await service.configure(id, { monitoring: false });
  const preview = service.removal(id)!;
  assert.equal(preview.pending, 2);
  assert.equal(preview.cursors, 2);
  await service.close();
  const interrupt = (point: "before" | "after") => {
    const child = spawnSync(process.execPath, ["--input-type=module", "-e", `
      import { openBoard } from "./src/git/database.ts";
      import { boardService } from "./src/board/service.ts";
      import { settings } from "./src/board/settings.ts";
      const [file, id, confirmation, point] = process.argv.slice(1);
      const db = openBoard(file);
      const service = boardService(db, settings(), undefined, { root: file + ".hooks" });
      const exec = db.exec.bind(db);
      db.exec = sql => {
        if (sql === "COMMIT" && point === "before") process.exit(71);
        exec(sql);
        if (sql === "COMMIT" && point === "after") process.exit(72);
      };
      service.removal(id, { confirmation });
    `, file, id, preview.confirmation, point], { windowsHide: true, timeout: 15000 });
    assert.equal(child.status, point === "before" ? 71 : 72);
  };
  interrupt("before");
  const restored = boardService(db, settings(), lab.run, { root });
  assert.deepEqual(restored.removal(id), preview);
  await restored.close();
  interrupt("after");
  assert.equal(db.prepare("SELECT count(*) n FROM worktrees").get()!.n, 0);
  assert.equal(readdirSync(folder).length, 2);
  // 同名で作り直されたファイルや他の通知は消さない。
  const replaced = readdirSync(cache)[0]!;
  publish(join(cache, replaced), { ordinal: 8 });
  publish(join(folder, "別.ready"), { sample: 1 });
  const resumed = boardService(db, settings(), lab.run, { root });
  assert.deepEqual(readdirSync(folder), ["別.ready"]);
  assert.deepEqual(readdirSync(cache), [replaced]);
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name='erasure_files'").get(), undefined);
  assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
  await resumed.close();
});

test("D1 解除後の保留・履歴・キャッシュは件数と対象を再照合して削除し、他のプロジェクトと Git を保つ", async t => {
  const lab = gitLab(t);
  const other = gitLab(t);
  const file = join(lab.data, "試験.sqlite");
  const root = file + ".hooks";
  using db = openBoard(file);
  const config = settings(file + ".json");
  config.save(lab.configs({ name: "手帳" }, { name: "地図", path: other.main }));
  const service = boardService(db, config, lab.run, { root });
  await service.rescan({});
  const here = service.list(false).rows.find(r => r.snapshot.path === lab.linked)!;
  const id = here.projectId;
  assert.throws(() => service.removal(id));
  const send = (cwd: string, session_id: string) =>
    receive(root, "claude", { cwd, session_id, hook_event_name: "SessionStart" });
  const first = await send(lab.cwd, "自分");
  const second = await send(other.cwd, "別の作業");
  assert.ok(first && second);
  service.tick();
  const report = { requestId: "req_one", worktreeId: here.id, title: "日付を選ぶ", head: lab.head,
    stage: "testing", create: true, expectedRevision: 0 };
  applyReport(db, "claude", report, new Date().toISOString(), lab.head);
  const pending = await invoke(file, "codex", "board_report", { ...report, requestId: "req_two", defer: true }, 0);
  assert.equal(pending.status, "pending");
  const inbox = join(root, "inbox");
  const old = new Date(Date.now() - 2 * day);
  utimesSync(join(inbox, readdirSync(inbox)[0]!), old, old);
  const late = await send(lab.cwd, "未処理");
  assert.ok(late);
  await service.configure(id, { monitoring: false });
  service.tick();
  await service.idle();
  assert.equal(service.diagnostics().reception.overdue, true);
  assert.equal(service.list(true).rows.length, 2);
  const plan = service.removal(id)!;
  assert.deepEqual({ ...plan, confirmation: "" }, { worktrees: 2, observations: 2, events: 1, tasks: 1,
    reports: 1, memos: 0, pending: 2, cursors: 2, confirmation: "" });
  publish(join(inbox, "遅れて届いた通知.ready"), late);
  assert.throws(() => service.removal(id, { confirmation: plan.confirmation }), /変わりました/);
  assert.equal(service.list(true).rows.length, 2);
  const preview = service.removal(id)!;
  assert.equal(preview.pending, 3);
  db.exec(`CREATE TEMP TRIGGER interrupt AFTER DELETE ON repositories BEGIN
    INSERT INTO commit_mappings VALUES(OLD.id, 'a', 'b', 'test', 'time'); END;
    PRAGMA defer_foreign_keys=ON`);
  assert.throws(() => service.removal(id, { confirmation: preview.confirmation }), /FOREIGN KEY/);
  db.exec("DROP TRIGGER interrupt");
  assert.deepEqual(service.removal(id), preview);
  service.removal(id, { confirmation: preview.confirmation });
  service.tick();
  assert.equal(service.list(true).rows.length, 0);
  assert.equal(service.list(false).rows.length, 2);
  assert.equal(service.detail(second.worktreeId).activity.length, 1);
  assert.equal(service.diagnostics().reception.pending, 0);
  assert.deepEqual(readdirSync(join(root, "cursors")), [second.sessionKey + ".json"]);
  assert.deepEqual(readdirSync(inbox), []);
  assert.deepEqual(loadCatalog(root).repos.map(r => r.trees.length), [2]);
  assert.ok(!JSON.stringify(history(db)).includes("手帳"));
  assert.equal(db.prepare("PRAGMA foreign_key_check").get(), undefined);
  assert.equal(lab.git(lab.linked, "rev-parse", "HEAD"), lab.head);
  assert.ok(existsSync(join(lab.linked, "sample.txt")));
  const restarted = boardService(db, settings(file + ".json"), lab.run, { root });
  await restarted.configure(null, { path: lab.main, target: "main" });
  restarted.tick();
  assert.ok(restarted.list(false).rows.every(row => !row.progress && row.projectId !== id));
  assert.equal(restarted.list(true).rows.length, 0);
});

test("48時間分の定期走査を仮想時計で再生し、途中の更新失敗から回復し、同一の履歴をまとめる", async t => {
  const { db, run, configs } = gitLab(t);
  const config = settings();
  config.save(configs({}));
  const responses = new Map<string, string | null>();
  let at = Date.now();
  const service = boardService(db, config, async (cwd, args, one) => {
    const key = JSON.stringify([cwd, args, one]);
    if (!responses.has(key)) responses.set(key, await run(cwd, args, one));
    return responses.get(key)!;
  }, { now: () => at });
  await service.rescan({});
  const before = service.list(false).rows[0]!;
  for (let i = 1; i <= 576; i++) {
    at += 300_000;
    if (i === 288) db.exec("CREATE TEMP TRIGGER fail BEFORE INSERT ON observations BEGIN SELECT RAISE(ABORT,'更新中断'); END");
    service.tick();
    if (i === 288) {
      await assert.rejects(service.idle());
      assert.ok(service.diagnostics().failed);
      db.exec("DROP TRIGGER fail");
    } else await service.idle();
  }
  assert.equal(service.diagnostics().failed, false);
  assert.equal(db.prepare("SELECT count(*) n FROM scans").get()!.n, 576);
  assert.equal(service.list(false).rows.length, 2);
  const detail = service.detail(before.id);
  assert.equal(detail.events.length, 1);
  assert.equal(Date.parse(detail.row.snapshot.observedAt), at);
  await service.close();
});

test("SQLite の上限によるディスク不足で受信箱を保持し、容量回復後に重複なしで取り込む", async t => {
  const { data, db, cwd, run, configs } = gitLab(t);
  const root = join(data, "容量");
  const config = settings();
  config.save(configs({}));
  const service = boardService(db, config, run, { root });
  await service.rescan({});
  const e = await receive(root, "codex", { cwd, session_id: "容量", hook_event_name: "SessionStart" });
  assert.ok(e);
  for (let i = 2; i <= 100; i++) {
    publish(join(root, "inbox", i + ".ready"), { ...e, ordinal: i, eventId: "evt_" + randomUUID() });
  }
  const pages = db.prepare("PRAGMA page_count").get()!.page_count;
  db.exec("PRAGMA max_page_count=" + pages);
  service.tick();
  assert.equal(service.diagnostics().reception.failure, "database");
  assert.equal(readdirSync(join(root, "inbox")).length, 100);
  assert.equal(db.prepare("SELECT count(*) n FROM events").get()!.n, 0);
  assert.equal(db.isTransaction, false);
  db.exec("PRAGMA max_page_count=10000");
  service.tick();
  assert.equal(service.diagnostics().reception.failure, null);
  assert.equal(service.detail(e.worktreeId).activity.length, 100);
  assert.equal(readdirSync(join(root, "inbox")).length, 0);
});

test("更新失敗時は元の版と控えを維持し、稼働中の WAL から新しい DB に別名復旧できる", async t => {
  const { data, run, configs, env } = gitLab(t);
  const file = join(data, "元.sqlite");
  const db = openBoard(file);
  const first = await scan(db, configs({}), { git: run });
  assert.ok(statSync(file + "-wal").size > 0);
  const copy = join(data, "控え.sqlite");
  const restore = join(data, "復旧.sqlite");
  const backup = (from: string, to: string) => spawnSync(process.execPath, [
    "--disable-warning=ExperimentalWarning", join(import.meta.dirname, "../src/git/backup.ts"),
    "--db", from, "--out", to,
  ], { env, encoding: "utf8", windowsHide: true });
  try {
    const result = backup(file, copy);
    assert.equal(result.status, 0, result.stderr);
    await scan(db, configs({}), { git: run });
    const bytes = readFileSync(copy);
    assert.equal(backup(file, copy).status, 1);
    assert.deepEqual(readFileSync(copy), bytes);
    assert.equal(backup(copy, restore).status, 0);
    const recovered = openBoard(restore);
    try { assert.deepEqual(history(recovered), [first]); }
    finally { recovered.close(); }
    // 移行で作成する表が既に存在する旧版を模擬し、途中の DDL 失敗を起こす。
    db.exec("PRAGMA user_version=2");
    assert.throws(() => openBoard(file));
    assert.equal(db.prepare("PRAGMA user_version").get()!.user_version, 2);
    assert.equal(history(db).length, 2);
    const preserved = readdirSync(data).find(path => path.includes(".v2-"))!;
    const source = openBoard(join(data, preserved), true);
    try { assert.deepEqual(history(source), history(db)); }
    finally { source.close(); }
  } finally { db.close(); }
});
