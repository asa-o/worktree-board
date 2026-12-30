import { details } from "./details.ts";
import { collectTimeline } from "./timeline.ts";
import { decodeWire as decode, wire as packet, type Wire as Packet } from "../cloud-contract/progress.ts";
import type { DatabaseSync } from "node:sqlite";
import type { Board } from "../board/model.ts";
import { checkSignal, limit, receipt, type Health, type Signal } from "../cloud-contract/sync.ts";
import { hash } from "./credentials.ts";
import { extract } from "./extract.ts";
import { collect } from "./signals.ts";
import { aliases, bindings, stop, transaction, type Binding } from "./state.ts";

export type Pending = { seq: number; body: string; fingerprint: string; slot: string };
function fingerprint(rows: unknown) {
  return hash(JSON.stringify(rows, (k, value) => k === "observedAt" || k === "at" ? undefined : value));
}

function latest(db: DatabaseSync) {
  return db.prepare("SELECT seq,scan_id FROM scans ORDER BY seq DESC LIMIT 1").get();
}

export function suspend(db: DatabaseSync, slot: string, warning: string) {
  db.prepare("UPDATE binding SET status='blocked', paired=0, warning=? WHERE slot=? AND status IN ('active','paused')").run(warning, slot);
  for (const table of ["packet", "delayed", "signal", "milestones", "stalled", "cursor"]) {
    db.prepare("DELETE FROM " + table + " WHERE slot=?").run(slot);
  }
  db.prepare("DELETE FROM packet WHERE slot=''").run();
}

export function reconcile(db: DatabaseSync, source: DatabaseSync, board: Board) {
  for (const b of bindings(db)) {
    if (!b.project) continue;
    const project = board.projects.find(p => p.monitoring && p.id === b.project);
    if (!project && db.prepare("SELECT 1 FROM automatic WHERE enabled=1").get()) {
      db.prepare("INSERT OR IGNORE INTO excluded VALUES(?)").run(b.project);
      suspend(db, b.slot, "この PC のみ");
    } else if (!project) stop(db, b.slot);
    else if (project.localOnly || db.prepare("SELECT 1 FROM excluded WHERE project=?").get(b.project)) {
      if (b.warning !== "この PC のみ") suspend(db, b.slot, "この PC のみ");
    } else if (b.warning === "この PC のみ") {
      db.prepare("UPDATE binding SET status=CASE WHEN (SELECT paused FROM automatic)=1 THEN 'paused' ELSE 'active' END,warning='' WHERE slot=?").run(b.slot);
    }
  }
  const lost = db.prepare(`SELECT slot FROM binding WHERE status='active'
    AND mapped != (SELECT count(*) FROM aliases a WHERE a.slot=binding.slot)`).all();
  for (const b of lost) {
    db.prepare("DELETE FROM packet WHERE slot=? OR slot=''").run(b.slot!);
    db.prepare("UPDATE binding SET status='blocked',warning='対応表を確認・再登録' WHERE slot=?").run(b.slot!);
  }
  const { scan, scan_id } = db.prepare("SELECT scan,scan_id FROM sender").get()!;
  const last = latest(source);
  if (scan && (!last || Number(last.seq) < Number(scan) ||
      source.prepare("SELECT scan_id FROM scans WHERE seq=?").get(scan)?.scan_id !== scan_id)) {
    // 削除で古い走査が消えた場合も、元の DB を確認できない間は解除だけを許可する。
    db.exec("DELETE FROM packet WHERE slot NOT IN (SELECT slot FROM binding WHERE status='retiring');" +
      "UPDATE binding SET status='blocked', warning='元の DB を確認・再登録' WHERE status!='retiring'");
  }
}

function status(b: Binding): Health {
  return b.warning === "上限超過" ? "oversized" : b.warning === "一部取得失敗" ? "partial" :
    b.warning ? "failed" : b.last ? "ok" : "pending";
}

export function prepare(db: DatabaseSync, source: DatabaseSync, board: Board, now: number): Pending | undefined {
  return transaction(db, () => {
    reconcile(db, source, board);
    const sender = db.prepare("SELECT * FROM sender").get()!;
    const all = bindings(db).filter(b => !db.prepare("SELECT 1 FROM hold WHERE slot=? AND until>?").get(b.slot, now));
    const retiring = all.find(b => b.status === "retiring");
    const old = db.prepare("SELECT * FROM packet").get() as Pending | undefined;
    const previous = old && decode(Buffer.from(old.body));
    if (old && !previous) throw new Error("再送内容の破損");
    if (old && previous && (retiring ? old.slot === retiring.slot && previous.kind === "retire" :
        Math.abs(now - Date.parse(previous.capturedAt)) < 60000)) return old;
    if (old) db.exec("DELETE FROM packet");
    const seq = Number(sender.seq) + 1;
    const common = { deviceId: String(sender.device), seq, v: 1 as const, capturedAt: new Date(now).toISOString() };
    function persist(value: Packet, fingerprint = "", check = "") {
      const body = JSON.stringify(packet.parse(value));
      if (Buffer.byteLength(body) > limit) throw new Error("容量超過");
      const slot = value.kind === "pulse" ? check : value.slotId;
      db.prepare("INSERT INTO packet VALUES(?,?,?,?)").run(seq, slot, body, fingerprint);
      db.prepare("UPDATE sender SET seq=?").run(seq);
      return { seq, slot, body, fingerprint };
    }
    if (retiring) return persist({ ...common, kind: "retire", slotId: retiring.slot });
    // 所有者の許可をサーバーで照合できるまでは、一覧も履歴も送信しない。
    const verify = db.prepare("SELECT slot FROM binding WHERE status='active' AND paired=0 AND slot NOT IN (SELECT slot FROM hold WHERE until>?) LIMIT 1").get(now);
    if (verify) {
      const id = String(verify.slot);
      return persist({ ...common, kind: "pulse", health: { [id]: "pending" } }, "", id);
    }
    const active = all.filter(b => b.status === "active");
    if (!active.length) return;
    const health: Record<string, Health> = {};
    const jobs: { p: Packet; key: string; priority: number }[] = [];
    for (const b of active.sort((a, b) => a.last - b.last)) {
      const slotId = b.slot;
      collect(db, source, board, b, now);
      const identify = aliases(db, slotId);
      const value = extract(board, b.project, b.allow, identify);
      const signals = db.prepare("SELECT payload FROM signal WHERE slot=? AND expires>? ORDER BY rowid LIMIT 20")
        .all(slotId, now).map(r => checkSignal(JSON.parse(String(r.payload)) as Signal, value.rows));
      let p: Packet = { ...common, kind: "replace", slotId, rows: value.rows, signals,
        quality: value.partial ? "partial" : "complete" };
      if (b.permission) {
        const extended = b.permission.options.includes("detail") && !value.partial ?
          details(board, b.project, value.rows, identify) : null;
        p = { ...p, v: 2, details: extended };
        if (Buffer.byteLength(JSON.stringify(p)) > limit) p.details = null;
      }
      const key = fingerprint([value.rows, p.v === 2 ? p.details : null]);
      const oversized = value.rows.length > 200 || Buffer.byteLength(JSON.stringify(p)) > limit;
      if (!value.partial && !oversized && p.v === 2 && b.permission?.options.includes("timeline")) {
        const heads = new Map(board.rows.filter(r => r.projectId === b.project && !r.archived && r.snapshot.worktreeId)
          .map(r => [identify(r.snapshot.worktreeId!), r.snapshot.head]));
        collectTimeline(db, source, b, value.rows, p.details, now, heads);
      }
      const warning = oversized ? "上限超過" : value.partial ? "一部取得失敗" : "";
      const recovered = b.warning && !warning;
      db.prepare("UPDATE binding SET warning=?, omitted=? WHERE slot=?").run(warning, value.omitted, slotId);
      b.warning = warning;
      health[slotId] = status(b);
      if (oversized || value.partial) {
        // 部分観測では確定した最後の全件を保持。既知の行の削除や未確定行の追加はしない。
        if (signals.length) jobs.push({ p: { ...p, rows: [], quality: "partial", ...(p.v === 2 && { details: null }) }, key: "", priority: 0 });
      } else if (signals.length || recovered || !b.last || now - b.last >= 300000 ||
          key !== b.fingerprint && now - b.last >= 10000) {
        jobs.push({ p, key, priority: signals.length ? 0 : 1 });
      }
    }
    const job = jobs.sort((a, b) => a.priority - b.priority)[0];
    const trouble = Object.values(health).some(h => h !== "ok" && h !== "pending");
    if ((trouble && now - Number(sender.pulse) >= 60000) || (!job && now - Number(sender.seen) >= 60000)) {
      return persist({ ...common, kind: "pulse", health });
    }
    if (job) return persist(job.p, job.key);
  });
}

export function acknowledge(db: DatabaseSync, source: DatabaseSync, item: Pending, response: unknown, now: number) {
  const ack = receipt.safeParse(response);
  if (!ack.success || ack.data.acceptedSeq !== item.seq) throw new Error("受領番号が異なります");
  transaction(db, () => {
    if (!db.prepare("DELETE FROM packet WHERE seq=?").run(item.seq).changes) return;
    const p = packet.parse(JSON.parse(item.body));
    const last = latest(source);
    db.prepare("UPDATE sender SET seen=?,scan=?,scan_id=?,warning=''").run(now, last?.seq ?? 0, last?.scan_id ?? null);
    if (p.kind === "retire") db.prepare("DELETE FROM binding WHERE slot=?").run(p.slotId);
    if (p.kind === "pulse") {
      db.prepare("UPDATE sender SET pulse=?").run(now);
      if (item.slot) db.prepare("UPDATE binding SET paired=1 WHERE slot=?").run(item.slot);
    }
    if (p.kind === "replace") {
      if (p.quality === "complete") db.prepare("UPDATE binding SET last=?, fingerprint=? WHERE slot=?").run(now, item.fingerprint, p.slotId);
      for (const s of p.signals) db.prepare("DELETE FROM signal WHERE slot=? AND json_extract(payload,'$.id')=?").run(p.slotId, s.id);
    }
  });
}

export function reject(db: DatabaseSync, item: Pending, code: number) {
  transaction(db, () => {
    if (!db.prepare("DELETE FROM packet WHERE seq=?").run(item.seq).changes) return;
    if (code === 401 || code === 409) {
      db.exec("UPDATE binding SET status='blocked',warning='登録の失効・復元・二重起動を確認'");
    } else if (item.slot) {
      db.prepare("UPDATE binding SET status='blocked',warning='共有範囲と入力を確認' WHERE slot=?").run(item.slot);
    } else {
      // 複数枠を含む死活が拒否された場合は、個別の同期で失効範囲を特定する。
      db.prepare("UPDATE sender SET pulse=?,seen=?,warning='共有許可の照合が必要です'").run(Date.now(), Date.now());
      db.exec("UPDATE binding SET fingerprint='' WHERE status='active'");
    }
  });
}

export function postpone(db: DatabaseSync, item: Pending, now: number) {
  transaction(db, () => {
    if (!item.slot || !db.prepare("DELETE FROM packet WHERE seq=?").run(item.seq).changes) return;
    db.prepare("INSERT OR REPLACE INTO hold VALUES(?,?)").run(item.slot, now + 60000);
    db.prepare("UPDATE binding SET paired=0, warning='v2 非対応・送信保留' WHERE slot=?").run(item.slot);
  });
}
