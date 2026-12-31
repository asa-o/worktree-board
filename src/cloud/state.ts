import { setupTimeline } from "./timeline.ts";
import { permission, type Permission } from "../cloud-contract/view.ts";
import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Field } from "../cloud-contract/sync.ts";

export interface Binding {
  slot: string; project: string; allow: Field[]; status: "waiting" | "active" | "paused" | "retiring" | "blocked";
  permission?: Permission; warning: string; last: number; fingerprint: string; omitted: number;
}

export function setupSignals(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS cursor(slot TEXT, kind TEXT, seq INTEGER, anchor TEXT, PRIMARY KEY(slot,kind));
    CREATE TABLE IF NOT EXISTS delayed(slot TEXT, cause TEXT, event TEXT, due INTEGER, done INTEGER, PRIMARY KEY(slot,cause));
    CREATE TABLE IF NOT EXISTS stalled(slot TEXT, place TEXT, since TEXT, PRIMARY KEY(slot,place));
    CREATE TABLE IF NOT EXISTS signal(slot TEXT, cause TEXT, payload TEXT, expires INTEGER, PRIMARY KEY(slot,cause));`);
}

export function openState(state: string, device: string, create: boolean) {
  const db = new DatabaseSync(join(state, "sync.sqlite"));
  try {
    db.exec("PRAGMA secure_delete=ON");
    if (create) {
      db.exec(`CREATE TABLE sender(device TEXT PRIMARY KEY, seq INTEGER DEFAULT 0, seen INTEGER DEFAULT 0, pulse INTEGER DEFAULT 0,
          scan INTEGER DEFAULT 0, scan_id TEXT, warning TEXT DEFAULT '', dropped INTEGER DEFAULT 0, gap INTEGER DEFAULT 0);
        CREATE TABLE binding(slot TEXT PRIMARY KEY, project TEXT, allow TEXT, status TEXT, warning TEXT DEFAULT '',
          last INTEGER DEFAULT 0, fingerprint TEXT DEFAULT '', omitted INTEGER DEFAULT 0, mapped INTEGER DEFAULT 0,
          paired INTEGER DEFAULT 0);
        CREATE TABLE aliases(slot TEXT, raw TEXT, external TEXT UNIQUE, PRIMARY KEY(slot,raw));
        CREATE TRIGGER count_alias AFTER INSERT ON aliases BEGIN
          UPDATE binding SET mapped=mapped+1 WHERE slot=NEW.slot;
        END;
        CREATE TABLE packet(seq INTEGER PRIMARY KEY, slot TEXT, body TEXT, fingerprint TEXT);`);
      setupSignals(db);
      db.prepare("INSERT INTO sender(device) VALUES (?)").run(device);
    }
    if (db.prepare("SELECT device FROM sender").get()?.device !== device) throw new Error();
    db.exec("CREATE TABLE IF NOT EXISTS hold(slot TEXT PRIMARY KEY, until INTEGER NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS view_grant(slot TEXT PRIMARY KEY, value TEXT NOT NULL)");
    db.exec("CREATE TABLE IF NOT EXISTS graph_position(slot TEXT, version TEXT, offset INTEGER, PRIMARY KEY(slot,version,offset))");
    db.exec(`CREATE TABLE IF NOT EXISTS automatic(id INTEGER PRIMARY KEY CHECK(id=1), enabled INTEGER DEFAULT 0,
      paused INTEGER DEFAULT 0, pending TEXT, protected BLOB);
      CREATE TABLE IF NOT EXISTS excluded(project TEXT PRIMARY KEY);
      CREATE TABLE IF NOT EXISTS autolink(project TEXT PRIMARY KEY, slot TEXT UNIQUE, stamp TEXT, linked INTEGER, warning TEXT DEFAULT '');
      CREATE TABLE IF NOT EXISTS completion(ticket TEXT PRIMARY KEY);
      INSERT OR IGNORE INTO automatic(id) VALUES(1)`);
    setupTimeline(db);
    // 旧版では起動ごとに送信を許可していた。移行だけでは送信を開始しない。
    if (db.prepare("PRAGMA user_version").get()?.user_version === 0) {
      transaction(db, () => {
        setSharing(db, false);
        db.exec("PRAGMA user_version=1");
      });
    }
    return db;
  } catch { db.close(); throw new Error("同期用 DB を確認できません"); }
}

export function transaction<T>(db: DatabaseSync, run: () => T) {
  db.exec("BEGIN IMMEDIATE");
  try {
    const value = run();
    db.exec("COMMIT");
    return value;
  } catch (e) { db.exec("ROLLBACK"); throw e; }
}

export function aliases(db: DatabaseSync, slot: string) {
  return (raw: string) => {
    const saved = db.prepare("SELECT external FROM aliases WHERE slot=? AND raw=?").get(slot, raw);
    if (saved) return String(saved.external);
    const id = randomUUID();
    db.prepare("INSERT INTO aliases VALUES (?,?,?)").run(slot, raw, id);
    return id;
  };
}

export function bindings(db: DatabaseSync): Binding[] {
  return db.prepare("SELECT b.*, g.value FROM binding b LEFT JOIN view_grant g USING(slot) ORDER BY b.rowid").all().map(b =>
    ({ ...b, allow: JSON.parse(String(b.allow)), ...(!!b.value && { permission: permission.parse(JSON.parse(String(b.value))) }) }) as Binding);
}

// 呼び出し側のトランザクションで全枠を同時に切り替える。解除要求は独立して残す。
export function setSharing(db: DatabaseSync, on: boolean) {
  db.prepare("UPDATE automatic SET paused=? WHERE enabled=1").run(Number(!on));
  if (on) {
    db.exec("UPDATE binding SET status='active',paired=0,last=0,fingerprint='' WHERE status='paused'");
  } else {
    db.exec(`UPDATE binding SET status='paused' WHERE status='active';
      DELETE FROM packet WHERE slot NOT IN (SELECT slot FROM binding WHERE status='retiring');
      DELETE FROM delayed; DELETE FROM signal; DELETE FROM milestones; DELETE FROM stalled;
      DELETE FROM cursor; DELETE FROM hold; UPDATE sender SET warning=''`);
    // recent は残しておき、時系列の再開点で空白と現在値を記録する。
  }
}

export function stop(db: DatabaseSync, slot: string) {
  db.prepare("INSERT OR IGNORE INTO excluded SELECT project FROM binding WHERE slot=? AND project!=''").run(slot);
  db.prepare("DELETE FROM autolink WHERE slot=?").run(slot);
  for (const table of ["graph_position", "recent", "milestones", "hold", "view_grant", "packet", "aliases", "cursor", "signal", "delayed", "stalled"]) db.prepare("DELETE FROM " + table + " WHERE slot=?").run(slot);
  db.prepare("DELETE FROM packet WHERE slot=''").run();
  db.prepare("UPDATE binding SET status='retiring', project='', allow='[]', warning='',fingerprint='',mapped=0 WHERE slot=?").run(slot);
}
