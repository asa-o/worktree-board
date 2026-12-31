import { createHash, randomUUID } from "node:crypto";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Bytes, doc, getDocFromServer, serverTimestamp, setDoc, type Firestore } from "firebase/firestore";
import type { Board } from "../board/model.ts";
import { standard, type Extension } from "../cloud-contract/automatic.ts";
import { checkSignal, limit, signal, type Field } from "../cloud-contract/sync.ts";
import type { Option } from "../cloud-contract/view.ts";
import { access, decodeSnapshot, matches, packetId, scope, type Access, type Scope, type Snapshot } from "../cloud-contract/windows.ts";
import { details } from "../cloud/details.ts";
import { extract } from "../cloud/extract.ts";
import { collect } from "../cloud/signals.ts";
import { setupSignals, transaction } from "../cloud/state.ts";

export type Selection = {
  enabled: boolean;
  target: Pick<Scope, "boardId" | "pc" | "generation">;
  automatic: Extension[] | null;
  excluded: string[];
  slots: {
    project: string;
    stamp: string;
    grant: Access;
    manual: { fields: Field[]; options: Option[] } | null;
  }[];
};

export function select(board: Board, config: Selection, project: string, stamp: string | null) {
  const item = board.projects.find(p => p.id === project);
  if (!config.enabled || !item?.monitoring || item.localOnly || config.excluded.includes(project)) return "停止";
  const index = config.slots.findIndex(s => s.project === project);
  const entry = config.slots[index];
  if (!entry || !stamp || entry.stamp !== stamp) return "接続先の確認";
  if (index >= 16) return "登録上限";
  const grant = access.safeParse(entry.grant).data;
  if (!grant || grant.boardId !== config.target.boardId || grant.pc !== config.target.pc ||
      grant.generation !== config.target.generation ||
      config.slots.some((s, i) => i !== index && (s.project === project || s.grant.slot === grant.slot))) return "登録の確認";
  const wanted = entry.manual ?? (config.automatic && standard(grant.slot, config.automatic));
  if (!wanted) return "停止";
  // 許可を縮小した場合も、新しい許可世代と項目を双方で確認するまで送らない。
  const same = (a: string[], b: string[]) => a.length === b.length && a.every(k => b.includes(k));
  if (!same(grant.fields, wanted.fields) || !same(grant.options, wanted.options)) return "許可の確認";
  return grant;
}

export function openOutbox(directory: string) {
  const db = new DatabaseSync(join(directory, "sharing-v3.sqlite"));
  db.exec(`PRAGMA secure_delete=ON;
    CREATE TABLE IF NOT EXISTS sender(id INTEGER PRIMARY KEY CHECK(id=1), dropped INTEGER DEFAULT 0, gap INTEGER DEFAULT 0);
    INSERT OR IGNORE INTO sender(id) VALUES(1);
    CREATE TABLE IF NOT EXISTS stream(
      id TEXT PRIMARY KEY, project TEXT NOT NULL, policy TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
      body BLOB, digest TEXT, attempts INTEGER NOT NULL DEFAULT 0, retry INTEGER NOT NULL DEFAULT 0,
      sent INTEGER NOT NULL DEFAULT 0, held INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS alias(
      stream TEXT NOT NULL, local TEXT NOT NULL, external TEXT NOT NULL UNIQUE, PRIMARY KEY(stream,local));`);
  setupSignals(db);
  return db;
}

export const key = (s: Scope) => [s.boardId, s.pc, s.generation, s.slot, s.epoch].join("/");
const hash = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const policy = (grant: Access) => JSON.stringify([grant.fields.toSorted(), grant.options.toSorted()]);

function clearPacket(db: DatabaseSync, id: string) {
  db.prepare("UPDATE stream SET body=NULL,digest=NULL,attempts=0,retry=0,sent=0 WHERE id=?").run(id);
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
    if (state.held || state.policy !== policy(approved) || state.project !== project) return "許可の確認";
    if (state.body) return "受領待ち";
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
    if (!decodeSnapshot(body, approved)) return "抽出内容の確認";
    db.prepare("UPDATE stream SET seq=?,body=?,digest=?,attempts=0,retry=0 WHERE id=?").run(seq, body, hash(body), id);
    return { seq, omitted, count: rows.length };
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

// 目録や PC 名から自 PC を推定しない。送信側で確認した設定と接続先、保存済みの許可をすべて照合する。
export function localProjection(db: DatabaseSync, board: Board, config: Selection, grant: Access, stamp: string | null) {
  if (board.scanning || config.target.boardId !== grant.boardId || config.target.pc !== grant.pc ||
      config.target.generation !== grant.generation) return;
  const entry = config.slots.find(s => matches(grant, s.grant));
  if (!entry || policy(grant) !== policy(entry.grant)) return;
  const state = db.prepare("SELECT project,policy,held FROM stream WHERE id=?").get(key(grant));
  if (!state || state.held || state.project !== entry.project || state.policy !== policy(grant)) return;
  const current = select(board, config, entry.project, stamp);
  if (typeof current === "string") return "paused";
  const result = transaction(db, () => projectRows(db, board, entry.project, current));
  if (!result || result.partial || result.rows.length > 200 || Buffer.byteLength(JSON.stringify(result)) > limit) return;
  return { rows: result.rows, details: result.details };
}

type Direct = {
  read: (packet: string) => Promise<{ generation: number; digest: string; status: string } | null>;
  create: (packet: string, s: Snapshot, body: Uint8Array) => Promise<void>;
};

export function destination(store: Firestore, target: Scope): Direct {
  const bound = scope.strip().parse(target);
  const { boardId, pc } = bound;
  const root = "boardsV3/" + boardId + "/machines/" + pc;
  return {
    async read(packet) {
      const result = await getDocFromServer(doc(store, root + "/receipts/" + packet));
      if (!result.exists()) return null;
      const { generation, digest, status } = result.data();
      return { generation, digest, status };
    },
    async create(packet, s, body) {
      if (!matches(s, bound) || packet !== packetId(s)) throw new Error("接続先の不一致");
      const { v, slot, generation, epoch, kind, seq } = s;
      await setDoc(doc(store, root + "/inbox/" + packet), {
        v, slot, generation, epoch, kind, seq, receivedAt: serverTimestamp(), body: Bytes.fromUint8Array(body),
      });
    },
  };
}

// 送信と受領を分ける。再起動後も先に受領欄を見る。通信中に停止・世代変更した場合は旧応答を反映しない。
export async function deliver(db: DatabaseSync, target: Direct | {
  submit: (body: Uint8Array) => Promise<{ generation: number; digest: string; status: string }>;
}, approved: Access,
  current: () => Access | string, now: number) {
  const id = key(approved);
  const state = db.prepare("SELECT * FROM stream WHERE id=?").get(id);
  if (!state?.body) return "待機";
  if (state.held) return "要確認";
  const active = () => {
    const grant = current();
    return typeof grant !== "string" && matches(approved, grant) && state.policy === policy(grant) &&
      db.prepare("SELECT digest FROM stream WHERE id=?").get(id)?.digest === state.digest;
  };
  if (!active()) return "停止";
  if (Number(state.retry) > now) return "再試行待ち";
  const hold = () => {
    db.prepare("UPDATE stream SET held=1 WHERE id=? AND digest=?").run(id, state.digest!);
    return "要確認";
  };
  const body = state.body;
  if (!(body instanceof Uint8Array) || hash(body) !== state.digest) return hold();
  const value = decodeSnapshot(body, approved);
  if (!value || value.seq !== state.seq) return hold();
  const packet = packetId(value);
  const retry = now + Math.min(300000, 5000 * 2 ** Number(state.attempts));
  db.prepare("UPDATE stream SET attempts=attempts+1,retry=? WHERE id=?").run(retry, id);
  try {
    const result = "submit" in target ? await target.submit(body) : await target.read(packet);
    if (!active()) return "停止";
    if (!result) {
      if ("submit" in target) return "再試行待ち";
      if (state.sent) return state.sent === 2 ? "要確認" : "受領待ち";
      try {
        await target.create(packet, value, body);
      } catch (error) {
        // 応答喪失後は同一文書の再作成も拒否される。追加送信を止めて受領確認だけを続ける。
        if (error && typeof error === "object" && "code" in error && error.code === "permission-denied") {
          db.prepare("UPDATE stream SET sent=2 WHERE id=? AND digest=?").run(id, state.digest!);
          return "要確認";
        }
        throw error;
      }
      db.prepare("UPDATE stream SET sent=1 WHERE id=? AND digest=?").run(id, state.digest!);
      return active() ? "受領待ち" : "停止";
    }
    if (result.generation !== approved.generation || result.digest !== state.digest ||
        !["accepted", "partial"].includes(result.status)) return hold();
    transaction(db, () => {
      for (const item of value.signals ?? []) {
        db.prepare("DELETE FROM signal WHERE slot=? AND json_extract(payload,'$.id')=?").run(id, item.id);
      }
      clearPacket(db, id);
    });
    return result.status === "accepted" ? "確定" : "一部取得失敗";
  } catch (error) {
    if (!active()) return "停止";
    if (error && typeof error === "object" && "code" in error &&
      (error.code === "permission-denied" || error.code === "unauthenticated")) return hold();
    return "再試行待ち";
  }
}
