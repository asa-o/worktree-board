import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import { join } from "node:path";
import type { Field } from "../cloud-contract/sync.ts";

export interface Binding {
  slot: string; project: string; allow: Field[]; status: "waiting" | "active" | "retiring" | "blocked";
  warning: string; last: number; fingerprint: string; omitted: number;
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
        CREATE TABLE cursor(slot TEXT, kind TEXT, seq INTEGER, anchor TEXT, PRIMARY KEY(slot,kind));
        CREATE TABLE packet(seq INTEGER PRIMARY KEY, slot TEXT, body TEXT, fingerprint TEXT);
        CREATE TABLE delayed(slot TEXT, cause TEXT, event TEXT, due INTEGER, done INTEGER, PRIMARY KEY(slot,cause));
        CREATE TABLE stalled(slot TEXT, place TEXT, since TEXT, PRIMARY KEY(slot,place));
        CREATE TABLE signal(slot TEXT, cause TEXT, payload TEXT, expires INTEGER, PRIMARY KEY(slot,cause));`);
      db.prepare("INSERT INTO sender(device) VALUES (?)").run(device);
    }
    if (db.prepare("SELECT device FROM sender").get()?.device !== device) throw new Error();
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
  return db.prepare("SELECT * FROM binding ORDER BY rowid").all().map(b =>
    ({ ...b, allow: JSON.parse(String(b.allow)) }) as Binding);
}

export function stop(db: DatabaseSync, slot: string) {
  for (const table of ["packet", "aliases", "cursor", "signal", "delayed", "stalled"]) db.prepare("DELETE FROM " + table + " WHERE slot=?").run(slot);
  db.prepare("DELETE FROM packet WHERE slot=''").run();
  db.prepare("UPDATE binding SET status='retiring', project='', allow='[]', warning='',fingerprint='',mapped=0 WHERE slot=?").run(slot);
}
