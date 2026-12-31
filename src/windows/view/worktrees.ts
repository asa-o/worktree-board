import type { BoardRow } from "../../board/model.ts";
import { compare, fromLocal, type Reading } from "../../board-view/model.ts";
import { categories, integrated, live, orders, select, type Category, type Filters } from "../../ui/view.ts";
import type { Places } from "../protocol.ts";
import type { SharedSlot } from "../reader.ts";
import { entries, matchesShared, normalize, type Entry } from "./sharedRows.ts";

type Item = Entry | { key: string; local: BoardRow; value: Reading; fresh: true };
// 他の PC には目録の UUID を使う。登録世代の異なる同一 ID も手元の操作対象にしない。
export const localPC = "local";

function matchesCategory(e: Entry, category: Category) {
  switch (category) {
    case "すべて": return true;
    case "要確認": return e.fresh && e.value.priority < 5;
    case "稼働中": return e.fresh && e.value.activity.some(live);
    case "取り込み待ち": return e.fresh && e.value.stage === "awaiting_merge" && !integrated(e.value.git);
    case "履歴内": return integrated(e.value.git);
    case "削除候補": return false;
  }
}

function matchesChanges(v: Reading, change: Filters["change"]) {
  const c = v.changes;
  if (change === "すべての変更") return true;
  if (v.git === "bare") return false;
  if (!c) return change === "取得不可";
  if (change === "競合") return !!c.conflicts;
  return change === "変更あり" ? c.tracked + c.untracked > 0 :
    change === "変更なし" && !c.conflicts && !c.tracked && !c.untracked;
}

// 共有の行をローカルの BoardRow に変換しない。削除・編集・Git 操作に渡せるのは view.rows だけ。
export function worktrees(board: Places, filters: Filters & { pc: string }, slots: SharedSlot[], now: number) {
  const { pc } = filters;
  const device = filters.history ? undefined : board.device;
  const devices = new Map<string, string>();
  const remoteProjects = new Map<string, string>();
  const localGroups = new Map<string, string>();
  const remote: SharedSlot[] = [];
  if (device) {
    devices.set(localPC, device.name + "（この PC）");
    for (const s of slots) {
      if (s.pc === device.pc && s.generation === device.generation) {
        const id = device.projects.find(p => p.slot === s.slot)?.project;
        if (id && board.projects.some(p => p.id === id && p.monitoring && !p.localOnly)) localGroups.set(s.group, id);
      } else {
        devices.set(s.pc, s.name);
        remote.push(s);
      }
    }
  }
  const projectId = (slot: SharedSlot) => localGroups.get(slot.group) ?? "shared/" + slot.group;
  for (const s of remote) if (!localGroups.has(s.group)) remoteProjects.set(projectId(s), s.project);
  const local = !device || !pc || pc === localPC;
  const view = select(local ? board : { ...board, rows: [] }, filters);
  const shared = entries(remote, now);
  const terms = normalize(filters.query).trim().split(/\s+/);
  const targets = new Set(view.targets);
  const items: Item[] = view.rows.map(row => ({ key: row.id, local: row, value: fromLocal(row), fresh: true }));
  for (const e of shared) {
    const { slot, row, value } = e;
    if (pc && pc !== slot.pc) continue;
    if (row.text?.target) targets.add(row.text.target);
    if (filters.source && !(row.task ? row.task.source === filters.source : value.activity.some(a => a.source === filters.source))) continue;
    if (filters.stage && value.stage !== filters.stage || filters.target && row.text?.target !== filters.target ||
        !matchesChanges(value, filters.change) || !matchesShared(e, filters.scope, terms)) continue;
    const id = projectId(slot);
    view.all++;
    view.projectCounts.set(id, (view.projectCounts.get(id) ?? 0) + 1);
    if (filters.project && filters.project !== id) continue;
    categories.forEach((category, i) => { if (matchesCategory(e, category)) view.counts[i]!++; });
    if (matchesCategory(e, filters.category)) items.push(e);
  }
  if (items.length > view.rows.length) {
    items.sort((a, b) => (filters.order === orders[0] ? Number(b.fresh) - Number(a.fresh) : 0) ||
      compare(a.value, b.value, filters.order));
  }
  const latest = remote.filter(s => !pc || pc === s.pc).flatMap(s => s.view ? [s.view.receivedAt] : []).sort().at(-1);
  return { ...view, targets: [...targets].sort(), devices, remoteProjects, items, shared, latest };
}
