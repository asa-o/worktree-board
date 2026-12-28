import type { Board, BoardRow, Project, Snapshot } from "../board/model.ts";
import { labels, reasons } from "../git/labels.ts";

export const categories = ["すべて", "要確認", "稼働中", "取り込み待ち", "履歴内"] as const;
export type Category = typeof categories[number];
export const changes = ["すべての変更", "変更あり", "変更なし", "競合", "取得不可"] as const;
export const orders = ["優先度順", "観測順", "件名順"] as const;
export interface Filters {
  history: boolean;
  main: boolean;
  project: string;
  query: string;
  category: Category;
  change: typeof changes[number];
  target: string;
  order: typeof orders[number];
}
export const initial: Filters = {
  history: false, main: false, project: "", query: "", category: "すべて", change: changes[0], target: "", order: orders[0],
};

export function loadFilters(): Filters {
  try {
    const input = JSON.parse(localStorage.getItem("board.filters") ?? "null");
    if (input && categories.includes(input.category) && changes.includes(input.change) && orders.includes(input.order) &&
      ["project", "query", "target"].every(key => typeof input[key] === "string") &&
      typeof input.main === "boolean" && typeof input.history === "boolean") return input;
  } catch { /* 保存を許可していないブラウザでも表示できる。 */ }
  return initial;
}

export function included(row: Snapshot) {
  return ["included", "mapped", "same"].includes(row.integration.state);
}

export function changed(row: Snapshot) {
  return row.changes ? row.changes.tracked + row.changes.untracked : null;
}

export function changeText(row: Snapshot) {
  const count = changed(row);
  if (row.changes?.conflicts) return "競合 " + row.changes.conflicts + "件";
  return count === null ? "取得不可" : count ? "変更あり " + count + "件" : "変更なし";
}

export function attention(row: Snapshot) {
  if (row.changes?.conflicts) return "競合あり";
  if (row.presence !== "registered") return "所在要確認";
  if (row.locked) return "ロック中";
  if (row.reachable === false) return "到達できる枝・タグなし";
  if (row.issues.length) return reasons[row.issues[0]!];
  if (row.integration.state === "pending" && !row.bare) return reasons[row.integration.reason];
  if (row.integration.state === "mapped") return "旧履歴を確認";
  if (included(row) && changed(row)) return "取り込み後の変更";
  return "";
}

export function branchName(row: Snapshot) {
  return row.branch ?? (row.detached ? "ブランチなし（detached HEAD）" : row.bare ? "bare 管理元" : "ブランチなし");
}

export function subject(row: Snapshot) {
  return row.subject || (row.bare ? "bare 管理元" : row.integration.reason === "unborn" ? "初回コミット前" : "件名なし");
}

const date = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "long" });
const time = new Intl.DateTimeFormat("ja-JP", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function stamp(at: string) { return date.format(new Date(at)); }
export function clock(at: string) { return time.format(new Date(at)); }

function matches(row: Snapshot, category: Category) {
  switch (category) {
    case "すべて": return true;
    case "要確認": return Boolean(attention(row));
    case "履歴内": return included(row);
    // Git から稼働・報告を推測しない。
    case "稼働中": case "取り込み待ち": return false;
  }
}

function priority(row: Snapshot) {
  return row.changes?.conflicts ? 1 : attention(row) ? 3 : 5;
}

function normalize(value: string) {
  return value.normalize("NFKC").toLowerCase();
}

function contains(row: BoardRow, project: Project, terms: string[]) {
  const s = row.snapshot;
  const text = normalize([project.name, row.id, s.subject, branchName(s), s.path, s.head, s.target,
    s.targetHead, s.base?.target, s.base?.targetHead, s.originHead, s.integration.firstIncluded, s.integration.mapped,
    labels[s.integration.state], attention(s)].join(" "));
  return terms.every(term => text.includes(term));
}

export function select(board: Board, filters: Filters) {
  const projects = new Map(board.projects.map(p => [p.id, p]));
  const terms = normalize(filters.query).trim().split(/\s+/);
  const inView = board.rows.filter(r => filters.main || !r.snapshot.main);
  const targets = new Set(inView.map(r => r.snapshot.target ?? "未設定"));
  const projectCounts = new Map<string, number>();
  const pool = inView.filter(row => {
    const s = row.snapshot;
    if (filters.target && (s.target ?? "未設定") !== filters.target) return false;
    if (filters.change !== changes[0] && !(filters.change === "変更あり" ? changed(s) : changeText(s).startsWith(filters.change))) return false;
    if (!contains(row, projects.get(row.projectId)!, terms)) return false;
    projectCounts.set(row.projectId, (projectCounts.get(row.projectId) ?? 0) + 1);
    return !filters.project || row.projectId === filters.project;
  });
  const counts = categories.map(category => pool.filter(row => matches(row.snapshot, category)).length);
  const rows = pool.filter(row => matches(row.snapshot, filters.category)).sort((a, b) => {
    const x = a.snapshot, y = b.snapshot;
    const first = filters.order === "優先度順" ? priority(x) - priority(y) :
      filters.order === "件名順" ? subject(x).localeCompare(subject(y), "ja") : 0;
    return first || (b.endedAt ?? y.observedAt).localeCompare(a.endedAt ?? x.observedAt) || a.id.localeCompare(b.id);
  });
  if (filters.target) targets.add(filters.target);
  return { projects, targets: [...targets].sort(), projectCounts, counts, rows,
    all: [...projectCounts.values()].reduce((a, b) => a + b, 0) };
}
