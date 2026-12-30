import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { content, taskAt, type StoredReport } from "../progress/store.ts";
import { textFields, type Row } from "../cloud-contract/sync.ts";
import { eventLimit, events, milestone, type Extra, type Milestone } from "../cloud-contract/progress.ts";
import { aliases, type Binding } from "./state.ts";
import { hash } from "./credentials.ts";

export function setupTimeline(db: DatabaseSync) {
  db.exec(`CREATE TABLE IF NOT EXISTS milestones(seq INTEGER PRIMARY KEY AUTOINCREMENT, slot TEXT, id TEXT UNIQUE, payload TEXT);
    CREATE INDEX IF NOT EXISTS milestones_by_slot ON milestones(slot,seq);
    CREATE TABLE IF NOT EXISTS recent(slot TEXT, place TEXT, git TEXT, activity TEXT, PRIMARY KEY(slot,place));`);
}

// 位置・見た状態・送信待ちの追加は同じ送信用トランザクションで確定する。
export function collectTimeline(db: DatabaseSync, source: DatabaseSync, b: Binding,
  rows: Row[], details: Extra[] | null, now: number, heads: Map<string, string | null>) {
  if (!b.permission?.options.includes("timeline")) return;
  const slot = b.slot, identify = aliases(db, slot);
  const at = new Date(now).toISOString();
  const tail = source.prepare("SELECT seq, request_id FROM reports ORDER BY seq DESC LIMIT 1").get();
  const previous = db.prepare("SELECT * FROM cursor WHERE slot=? AND kind='timeline'").get(slot);
  const gap = !!previous?.seq && source.prepare("SELECT request_id FROM reports WHERE seq=?").get(previous.seq)?.request_id !== previous.anchor;
  function add(value: Omit<Milestone, "id" | "order">) {
    const id = randomUUID();
    const order = Number(db.prepare("INSERT INTO milestones(slot,id) VALUES(?,?)").run(slot, id).lastInsertRowid);
    const payload = milestone.parse({ ...value, order, id });
    db.prepare("UPDATE milestones SET payload=? WHERE seq=?").run(JSON.stringify(payload), order);
  }
  if (previous && !gap && tail && Number(tail.seq) > Number(previous.seq)) {
    const records = source.prepare(`SELECT r.* FROM reports r JOIN worktrees w ON w.id=r.worktree_id
      WHERE w.repo_id=? AND r.seq>? AND r.seq<=? AND r.status='accepted' ORDER BY r.seq`)
      .all(b.project, previous.seq!, tail.seq!) as unknown as StoredReport[];
    for (const report of records) {
      if (!report.task_id || !report.revision) continue;
      const placeId = identify(report.worktree_id);
      if (!rows.some(r => r.placeId === placeId)) continue;
      const t = content(report);
      const old = report.revision > 1 ? taskAt(source, report.task_id, report.revision - 1) : null;
      const text: NonNullable<Row["text"]> = {};
      const fields = { title: t.title, next: t.next, checked: t.verification?.checked, remaining: t.verification?.remaining };
      for (const key of b.allow) {
        if (key === "branch" || key === "target") continue;
        const value = fields[key];
        if (value && textFields[key].safeParse(value).success) text[key] = value;
      }
      add({ placeId, at: t.reportedAt, kind: old && (old.worktreeId !== report.worktree_id || old.source !== t.source) ? "handoff" : "report",
        text, task: { taskId: identify(report.task_id), revision: report.revision, source: t.source,
          reportedAt: t.reportedAt, stage: t.stage, verification: t.verification?.status ?? "unreported" } });
    }
  }
  for (const [index, r] of rows.entries()) {
    const placeId = r.placeId, detail = details?.[index];
    const before = db.prepare("SELECT * FROM recent WHERE slot=? AND place=?").get(slot, placeId);
    const git = hash(JSON.stringify([r.git, r.text?.branch, r.text?.target, detail?.tracking, detail?.ahead, detail?.behind,
      heads.get(placeId)]));
    const activity = hash(JSON.stringify(detail?.activity ?? r.activity, (k, v) => k === "at" ? undefined : v));
    const state = { placeId, at, ...(detail && { detail }) };
    // 観測済みの場所で読み取り位置自体が失われた場合も、空白期間を隠さない。
    const missing = gap || (!previous && !!before);
    if (missing) add({ placeId, at, kind: "gap" });
    if (!before || missing) add({ ...state, kind: "initial", task: r.task, text: r.text, git: r.git, activity: r.activity });
    else {
      if (before.git !== git) add({ ...state, kind: "git", git: r.git, text: r.text });
      if (before.activity !== activity) add({ ...state, kind: "activity", activity: r.activity });
    }
    db.prepare("INSERT OR REPLACE INTO recent VALUES(?,?,?,?)").run(slot, placeId, git, activity);
  }
  db.prepare("INSERT OR REPLACE INTO cursor VALUES(?,'timeline',?,?)").run(slot, tail?.seq ?? 0, tail?.request_id ?? "");
}

export function eventBatch(db: DatabaseSync, deviceId: string, deferred: readonly string[] = []) {
  const next = db.prepare(`SELECT m.slot FROM milestones m JOIN binding b ON b.slot=m.slot
    WHERE b.status='active' AND b.paired=1 AND b.last>0
      AND m.slot NOT IN (SELECT value FROM json_each(?)) ORDER BY m.seq LIMIT 1`).get(JSON.stringify(deferred));
  if (!next) return;
  const items: Milestone[] = [];
  const body = { v: 2, deviceId, slotId: next.slot, items };
  for (const r of db.prepare("SELECT payload FROM milestones WHERE slot=? ORDER BY seq LIMIT 20").all(next.slot!)) {
    items.push(JSON.parse(String(r.payload)));
    if (Buffer.byteLength(JSON.stringify(body)) > eventLimit) { items.pop(); break; }
  }
  return events.parse(body);
}
