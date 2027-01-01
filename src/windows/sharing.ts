import { randomUUID } from "node:crypto";
import { DatabaseSync } from "node:sqlite";
import type { Board } from "../board/model.ts";
import { standard, type Extension } from "../cloud-contract/automatic.ts";
import { checkSignal, limit, signal } from "../cloud-contract/sync.ts";
import { access, decodeSnapshot, scope, type Access, type Scope, type Snapshot } from "../cloud-contract/windows.ts";
import { details } from "../cloud/details.ts";
import { extract } from "../cloud/extract.ts";
import { collect } from "../cloud/signals.ts";
import { setupSignals, transaction } from "../cloud/state.ts";

export type Selection = {
  enabled: boolean;
  target: Pick<Scope, "boardId" | "pc" | "generation">;
  extra: Extension[];
  slots: {
    project: string;
    stamp: string;
    grant: Access;
  }[];
};

export function select(board: Board, config: Selection, project: string, stamp: string | null) {
  const item = board.projects.find(p => p.id === project);
  if (!config.enabled || !item?.monitoring || item.localOnly) return "停止";
  const index = config.slots.findIndex(s => s.project === project);
  const entry = config.slots[index];
  if (!entry || !stamp || entry.stamp !== stamp) return "接続先の確認";
  if (index >= 16) return "登録上限";
  const grant = access.safeParse(entry.grant).data;
  if (!grant || grant.boardId !== config.target.boardId || grant.pc !== config.target.pc ||
      grant.generation !== config.target.generation ||
      config.slots.some((s, i) => i !== index && (s.project === project || s.grant.slot === grant.slot))) return "登録の確認";
  const wanted = standard(grant.slot, config.extra);
  // 許可を縮小した場合も、新しい許可世代と項目を双方で確認するまで送らない。
  const same = (a: string[], b: string[]) => a.length === b.length && a.every(k => b.includes(k));
  if (!same(grant.fields, wanted.fields) || !same(grant.options, wanted.options)) return "許可の確認";
  return grant;
}

export function openOutbox() {
  const db = new DatabaseSync(":memory:");
  db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS sender(id INTEGER PRIMARY KEY CHECK(id=1), dropped INTEGER DEFAULT 0, gap INTEGER DEFAULT 0);
    INSERT OR IGNORE INTO sender(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS stream(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, policy TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
      body BLOB);
    CREATE TABLE IF NOT EXISTS alias(
      stream TEXT NOT NULL, local TEXT NOT NULL, external TEXT NOT NULL UNIQUE, PRIMARY KEY(stream,local));`);
  setupSignals(db);
  return db;
}

export const key = (s: Scope) => [s.boardId, s.pc, s.generation, s.slot, s.epoch].join("/");
const policy = (grant: Access) => JSON.stringify([grant.fields.toSorted(), grant.options.toSorted()]);

function clearPacket(db: DatabaseSync, id: string) {
  db.prepare("UPDATE stream SET body=NULL WHERE id=?").run(id);
}

// 停止中の事象を再開時に拾わない。確定済みかもしれない通番は再利用しない。
function stopStream(db: DatabaseSync, id: string) {
  clearPacket(db, id);
  for (const table of ["signal", "delayed", "cursor", "stalled"]) db.prepare("DELETE FROM " + table + " WHERE slot=?").run(id);
}

export function pause(db: DatabaseSync, s: Scope) {
  transaction(db, () => stopStream(db, key(s)));
}

export function prepare(db: DatabaseSync, board: Board, project: string, grant: Access, now: number, source?: DatabaseSync) {
  return transaction(db, () => {
    const approved = access.parse(grant);
    const id = key(approved);
    const item = board.projects.find(p => p.id === project);
    if (!item?.monitoring || item.localOnly) { stopStream(db, id); return "停止"; }
    if (board.rows.filter(r => r.projectId === project && !r.archived && r.snapshot.presence !== "ended").length > 200) {
      return "上限超過";
    }
    db.prepare("INSERT OR IGNORE INTO stream(id,project,policy) VALUES(?,?,?)").run(id, project, policy(approved));
    const state = db.prepare("SELECT * FROM stream WHERE id=?").get(id)!;
    if (state.policy !== policy(approved) || state.project !== project) return "許可の確認";
    if (state.body) return "更新中";
    if (board.scanning || !item.observedAt) return "走査待ち";
    const projected = projectRows(db, board, project, approved);
    if (!projected) return "作業場所の確認";
    const { rows, omitted, partial } = projected;
    if (source) collect(db, source, board, { slot: id, project }, now, projected.identify);
    const signals = db.prepare("SELECT payload FROM signal WHERE slot=? AND expires>? ORDER BY rowid LIMIT 20")
      .all(id, now).map(r => checkSignal(signal.parse(JSON.parse(String(r.payload))), rows));
    const seq = Number(state.seq) + 1;
    const data = {
      ...scope.strip().parse(approved),
      v: 3, kind: "snapshot", seq, capturedAt: new Date(now).toISOString(), quality: partial ? "partial" : "complete",
      rows, details: projected.details,
    };
    // 大きい一覧に候補を追加できない場合は、未送信分を次回に残す。
    let body = Buffer.from(JSON.stringify(signals.length ? { ...data, signals } : data));
    while (body.length > limit && signals.length) {
      signals.pop();
      body = Buffer.from(JSON.stringify(signals.length ? { ...data, signals } : data));
    }
    if (body.length > limit) return "上限超過";
    const value = decodeSnapshot(body, approved);
    if (!value) return "抽出内容の確認";
    db.prepare("UPDATE stream SET seq=?,body=? WHERE id=?").run(seq, body, id);
    return { seq, omitted, count: rows.length, value };
  });
}

function projectRows(db: DatabaseSync, board: Board, project: string, approved: Access) {
  const id = key(approved);
  const generations = new Map<string, number | null>();
  for (const r of board.rows) {
    if (r.projectId === project && !r.archived && r.snapshot.worktreeId) {
      if (generations.has(r.snapshot.worktreeId)) return;
      generations.set(r.snapshot.worktreeId, r.snapshot.generation);
    }
  }
  const identify = (raw: string) => {
    const local = JSON.stringify([raw, generations.get(raw) ?? null]);
    const saved = db.prepare("SELECT external FROM alias WHERE stream=? AND local=?").get(id, local);
    if (saved) return String(saved.external);
    const external = randomUUID();
    db.prepare("INSERT INTO alias VALUES(?,?,?)").run(id, local, external);
    return external;
  };
  const { rows, omitted, partial } = extract(board, project, approved.fields, identify);
  return { rows, omitted, partial, identify, details: approved.options.includes("detail") ? details(board, project, rows, identify) : null };
}

// 共有元のメモリに取り込んだ通知候補だけを消す。次の送信は常に最新の全件。
export function consume(db: DatabaseSync, value: Snapshot, recorded = true) {
  const id = key(value);
  transaction(db, () => {
    const updated = db.prepare("UPDATE stream SET body=NULL WHERE id=? AND seq=? AND body IS NOT NULL").run(id, value.seq);
    if (!updated.changes || !recorded) return;
    for (const item of value.signals ?? []) {
      db.prepare("DELETE FROM signal WHERE slot=? AND json_extract(payload,'$.id')=?").run(id, item.id);
    }
  });
}
