import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { copyFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { test, type TestContext } from "node:test";
import { checkpoint, validateCheckpoint } from "../src/board/update.ts";
import { migration, newLocation, savedLocation } from "../src/board/migration.ts";
import { applyTarget, shortcuts } from "../src/board/startup.ts";
import { credentials, identity, paths } from "../src/cloud/credentials.ts";
import { openState } from "../src/cloud/state.ts";
import { lockWriter, openBoard, WriterBusy } from "../src/git/database.ts";
import { createLab } from "../src/probe/lab.ts";

const windows = { skip: process.platform !== "win32" };
const bundled = { projectId: "fictional-board", region: "asia-northeast1", boardDomain: "board.example.com" };
function fixture(t: TestContext) {
  const lab = createLab();
  t.after(lab.close);
  const local = lab.env.LOCALAPPDATA;
  const folders = { desktop: join(lab.data, "画面"), logon: join(lab.data, "起動") };
  for (const dir of Object.values(folders)) mkdirSync(dir);
  const exe = join(lab.data, "worktree-board.exe");
  writeFileSync(exe, "");
  const standard = join(local, "WorktreeBoard/board.sqlite");
  const file = join(lab.data, "外部の DB.sqlite");
  const config = join(lab.data, "登録 先.json");
  const options = { file, config, port: 0 };
  writeFileSync(config, '{"repositories":[]}');
  using db = openBoard(file);
  db.exec("INSERT INTO memos(id,body,updated_at) VALUES('id','試験','2026-12-01')");
  db.exec("INSERT INTO scans(scan_id,observed_at,config_key,partial) VALUES('scan','2026-12-01','key',0)");
  const inbox = file + ".hooks/inbox";
  mkdirSync(inbox, { recursive: true });
  writeFileSync(join(inbox, "sample.ready"), "sample");
  return { exe, file, config, local, options, folders, inbox, standard };
}

test("T22・T23 更新直前の2つの DB と設定を控え、資格・受信箱は復元せず形式不一致で停止", windows, t => {
  const { exe, file, config, local, options, folders, inbox } = fixture(t);
  applyTarget(bundled, local);
  const { state, target, fileId } = paths(file, local);
  const key = credentials(state, target, fileId, true)!;
  using sync = openState(state, key.deviceId, true);
  sync.exec("INSERT INTO packet VALUES(9,'slot','{}','sample')");
  migration(local, bundled, folders, options)!.apply(exe);
  using writer = lockWriter(file);
  using source = openBoard(file);
  source.exec("PRAGMA journal_mode=WAL; UPDATE memos SET body='更新直前'");
  const id = checkpoint(local, bundled, file);
  const dir = join(local, "WorktreeBoard", "before-update-" + id);
  using board = openBoard(join(dir, "board.sqlite"), true);
  using copy = new DatabaseSync(join(dir, "sync.sqlite"), { readOnly: true });
  assert.equal(board.prepare("SELECT body FROM memos").get()?.body, "更新直前");
  assert.equal(copy.prepare("SELECT seq FROM packet").get()?.seq, 9);
  assert.ok(readFileSync(join(dir, "settings.json")).equals(readFileSync(config)));
  assert.ok(!existsSync(join(dir, "sender.dpapi")));
  writeFileSync(join(inbox, "next.ready"), "受信待ち");
  validateCheckpoint(local, bundled, file, id);
  assert.throws(() => validateCheckpoint(local, bundled, file, "../"));
  sync.exec("PRAGMA user_version=2");
  assert.throws(() => validateCheckpoint(local, bundled, file, id));
  sync.exec("PRAGMA user_version=1");
  source.exec("PRAGMA user_version=99");
  assert.throws(() => validateCheckpoint(local, bundled, file, id));
  assert.ok(existsSync(join(inbox, "next.ready")));
  assert.equal(identity(file), fileId);
});

test("T15 手動指定の移行時に稼働中・設定変更・同名の別 DB を拒否する", windows, t => {
  const { exe, file, config, local, options, folders, standard } = fixture(t);
  assert.equal(migration(local, bundled, folders), undefined);
  const plan = migration(local, bundled, folders, options)!;
  {
    using writer = lockWriter(file);
    assert.throws(() => plan.apply(exe), WriterBusy);
  }
  writeFileSync(config, '{"repositories":[]}\n');
  assert.throws(() => plan.apply(exe));
  assert.equal(savedLocation(local), undefined);
  const current = migration(local, bundled, folders, options)!;
  current.apply(exe);
  assert.deepEqual(savedLocation(local), options);
  renameSync(file, file + ".old");
  copyFileSync(file + ".old", file);
  assert.throws(() => savedLocation(local));
  assert.equal(existsSync(standard), false);
});

test("T15 外部の DB・同期状態・資格と受信待ちを保持し、旧リンクから一度だけ保存先を確定", windows, t => {
  const { exe, file, config, local, options, folders, inbox, standard } = fixture(t);
  shortcuts(file, 0, config, { desktop: true, logon: true }, folders);
  applyTarget(bundled, local);
  const { state, target, fileId } = paths(file, local);
  const key = credentials(state, target, fileId, true)!;
  const sender = join(state, "sender.dpapi");
  const encrypted = readFileSync(sender);
  {
    using db = openState(state, key.deviceId, true);
    db.exec("UPDATE automatic SET enabled=1, paused=1; INSERT INTO excluded VALUES('excluded')");
    db.exec("INSERT INTO binding(slot,project,allow,status) VALUES('slot','sample','[]','paused')");
    db.exec("INSERT INTO packet VALUES(9,'slot','{}','sample')");
  }
  const sync = join(state, "sync.sqlite");
  const syncId = identity(sync);
  assert.throws(() => migration(local, { ...bundled, boardDomain: "other.example.com" }, folders));
  const draft = migration(local, bundled, folders)!;
  assert.ok(draft.desktop && draft.logon && draft.shared);
  assert.deepEqual(draft.options, options);
  assert.equal(savedLocation(local), undefined);
  const old = ["desktop", "logon"].map(key => readFileSync(join(folders[key as keyof typeof folders], "Worktree Board.lnk")));
  const dir = draft.apply(exe);
  assert.ok(old[0]!.equals(readFileSync(join(dir, "desktop.lnk.bak"))));
  assert.ok(old[1]!.equals(readFileSync(join(dir, "logon.lnk.bak"))));
  const check = spawnSync(join(process.env.SystemRoot!, "System32/WindowsPowerShell/v1.0/powershell.exe"),
    ["-NoProfile", "-NonInteractive", "-Command",
      "$s=(New-Object -ComObject WScript.Shell).CreateShortcut($env:TEST_LINK); if ($s.TargetPath -ne $env:TEST_EXE -or $s.Arguments) {exit 1}"],
    { windowsHide: true, env: { ...process.env, TEST_LINK: join(folders.desktop, "Worktree Board.lnk"), TEST_EXE: exe } });
  assert.equal(check.status, 0);
  assert.ok(!existsSync(join(folders.logon, "Worktree Board.lnk")));
  assert.throws(() => draft.apply(exe));
  assert.equal(existsSync(standard), false);
  assert.deepEqual(savedLocation(local), options);
  assert.equal(identity(file), fileId);
  assert.equal(identity(sync), syncId);
  assert.ok(readFileSync(sender).equals(encrypted));
  assert.equal(credentials(state, target, fileId, false)?.deviceId, key.deviceId);
  assert.ok(!existsSync(join(dir, "sender.dpapi")));
  assert.ok(readFileSync(config).equals(readFileSync(join(dir, "settings.json"))));
  assert.equal(readFileSync(join(inbox, "sample.ready"), "utf8"), "sample");
  for (const name of [file, join(dir, "board.sqlite")]) {
    using db = openBoard(name, true);
    assert.equal(db.prepare("SELECT body FROM memos").get()?.body, "試験");
    assert.equal(db.prepare("SELECT scan_id FROM scans").get()?.scan_id, "scan");
  }
  for (const name of [sync, join(dir, "sync.sqlite")]) {
    using db = new DatabaseSync(name, { readOnly: true });
    assert.equal(db.prepare("SELECT paused FROM automatic WHERE enabled=1").get()?.paused, 1);
    assert.equal(db.prepare("SELECT status FROM binding").get()?.status, "paused");
    assert.equal(db.prepare("SELECT project FROM excluded").get()?.project, "excluded");
    assert.equal(db.prepare("SELECT seq FROM packet").get()?.seq, 9);
  }
});
test("T15 新規を選んだ後も以前のリンクの出現を再検査し、承認前は未作成のまま保つ", windows, t => {
  const { folders, local, file, config, standard } = fixture(t);
  const plan = newLocation(local, bundled, folders);
  assert.equal(existsSync(standard), false);
  shortcuts(file, 0, config, { desktop: true, logon: false }, folders);
  assert.throws(() => plan.apply());
  assert.equal(existsSync(standard), false);
});

test("T15 新規の承認後だけ既定 DB を作成し、再利用する", windows, t => {
  const { folders, local, standard } = fixture(t);
  const plan = newLocation(local, bundled, folders);
  assert.equal(savedLocation(local), undefined);
  plan.apply();
  assert.deepEqual(savedLocation(local), { file: standard, port: 47831 });
  assert.throws(() => plan.apply());
});
