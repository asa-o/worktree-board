import { createHash, randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import { milestone, type Milestone } from "../cloud-contract/progress.ts";
import type { SharedNotice } from "../cloud-contract/reader.ts";
import type { Row } from "../cloud-contract/sync.ts";
import { packetId, type Snapshot } from "../cloud-contract/windows.ts";

function change(before: Row | undefined, row: Row, gap: boolean): Milestone["kind"] | undefined {
  if (gap) return "gap";
  if (!before) return "initial";
  if (!isDeepStrictEqual(before.task, row.task) || before.text?.title !== row.text?.title) return "report";
  if (!isDeepStrictEqual(before.activity, row.activity) || before.missingReport !== row.missingReport) return "activity";
  if (!isDeepStrictEqual(before.git, row.git) || before.text?.branch !== row.text?.branch ||
      before.text?.target !== row.text?.target || before.presence !== row.presence) return "git";
}

function page<T extends { id: string }>(list: T[], cursor: string | null) {
  const start = cursor ? list.findIndex(v => v.id === cursor) : 0;
  if (start < 0) throw new Error();
  const items = list.slice(start, start + 20);
  while (items.length && Buffer.byteLength(JSON.stringify(items)) > 128 * 1024) items.pop();
  if (list.length && !items.length) throw new Error();
  return { items, next: list[start + items.length]?.id ?? null };
}

// 相手・共有枠ごとに、公開した内容の変化だけを現在の共有セッション中に保持する。
export function journal() {
  let last: Snapshot | undefined, gap = false;
  let timeline: Milestone[] = [], notices: SharedNotice[] = [];
  return {
    missing() { gap = true; },
    update(s: Snapshot, now: number) {
      if (s.quality !== "complete") { gap = true; return; }
      const previous = new Map(last?.rows.map(r => [r.placeId, r]));
      for (const row of s.rows) {
        const kind = change(previous.get(row.placeId), row, gap);
        if (!kind) continue;
        const item = milestone.parse({ id: randomUUID(), at: s.capturedAt, order: s.seq, kind, placeId: row.placeId,
          ...(row.task && { task: row.task }), ...(row.text && { text: row.text }), activity: row.activity, git: row.git });
        timeline.unshift(item);
      }
      timeline = timeline.slice(0, 500).filter(m => now - Date.parse(m.at) < 30 * 86400000);
      if (last) for (const signal of s.signals ?? []) {
        const id = createHash("sha256").update(s.slot + "/" + signal.id).digest("hex");
        if (notices.some(n => n.id === id)) continue;
        const age = now - Date.parse(signal.occurredAt);
        notices.unshift({ v: 3, id, pc: s.pc, generation: s.generation, slot: s.slot, epoch: s.epoch,
          version: packetId(s), signal, createdAt: s.capturedAt, previous: null, readAt: null,
          expiresAt: new Date(now + 14 * 86400000).toISOString(),
          historyOnly: !!signal.historyOnly || signal.source === "user" || age < 0 || age >= 600000 });
      }
      notices = notices.slice(0, 500).filter(n => Date.parse(n.expiresAt) > now);
      gap = false;
      last = s;
    },
    head() {
      const n = notices[0];
      return n ? { id: n.id, expiresAt: n.expiresAt } : null;
    },
    events(place: string, cursor: string | null) {
      return page(timeline.filter(m => m.placeId === place), cursor);
    },
    notices(cursor: string | null) { return page(notices, cursor); },
  };
}
