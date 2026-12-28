import type { Activity, Board, BoardRow, Project, Session, Snapshot } from "../board/model.ts";
import type { ActivityEvent, Source } from "../contracts.ts";
import { labels, reasons } from "../git/labels.ts";

export const categories = ["すべて", "要確認", "稼働中", "取り込み待ち", "履歴内"] as const;
export type Category = typeof categories[number];
export const changes = ["すべての変更", "変更あり", "変更なし", "競合", "取得不可"] as const;
export const orders = ["優先度順", "観測順", "件名順"] as const;
export const products = { claude: "Claude Code", codex: "Codex" };
export const states: Record<Activity, string> = {
  idle: "待機", running: "処理中", permission: "承認要求", stopped: "応答終了", interrupted: "中断",
  failed: "応答エラー", ended: "セッション終了", moved: "移動済み", stale: "更新途絶",
};
export const notifications: Record<ActivityEvent["kind"], string> = {
  "session.started": "セッション開始", "session.ended": "セッション終了", "turn.started": "処理開始",
  "turn.stopped": "応答終了", "turn.interrupted": "中断", "turn.failed": "応答エラー", "tool.used": "ツール実行",
  "tool.failed": "ツールエラー", "permission.requested": "承認要求", "child.started": "子の開始", "child.stopped": "子の終了",
};
export interface Filters {
  history: boolean;
  main: boolean;
  project: string;
  query: string;
  source: Source | "";
  category: Category;
  change: typeof changes[number];
  target: string;
  order: typeof orders[number];
}
export const initial: Filters = {
  history: false, main: false, project: "", query: "", source: "", category: "すべて", change: changes[0], target: "", order: orders[0],
};

export function loadFilters(): Filters {
  try {
    const input = JSON.parse(localStorage.getItem("board.filters") ?? "null");
    if (input && categories.includes(input.category) && changes.includes(input.change) && orders.includes(input.order) &&
      ["project", "query", "target"].every(key => typeof input[key] === "string") &&
      ["", "claude", "codex"].includes(input.source ?? "") &&
      typeof input.main === "boolean" && typeof input.history === "boolean") return { ...input, source: input.source ?? "" };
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

export function live(s: Session) {
  return s.state === "running" || s.state === "permission";
}

export function primary(sessions: Session[]) {
  return sessions.find(s => s.state === "permission") ?? sessions.find(s => !s.parent && live(s)) ??
    sessions.find(live) ?? sessions.find(s => !s.parent) ?? sessions[0];
}

export function attention(row: Snapshot, sessions: Session[] = []) {
  if (row.changes?.conflicts) return "競合あり";
  if (sessions.filter(s => !s.parent && live(s)).length > 1) return "複数セッションが稼働中";
  if (sessions.some(s => s.state === "permission")) return "元の製品で承認を確認";
  if (row.presence !== "registered") return "所在要確認";
  if (row.locked) return "ロック中";
  if (row.reachable === false) return "到達できる枝・タグなし";
  if (row.issues.length) return reasons[row.issues[0]!];
  if (row.integration.state === "pending" && !row.bare) return reasons[row.integration.reason];
  if (row.integration.state === "mapped") return "旧履歴を確認";
  if (included(row) && changed(row)) return "取り込み後の変更";
  if (sessions.some(s => s.state === "stale")) return "更新途絶";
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

function matches({ snapshot: row, sessions, archived }: BoardRow, category: Category) {
  switch (category) {
    case "すべて": return true;
    case "要確認": return Boolean(attention(row, archived ? [] : sessions));
    case "履歴内": return included(row);
    // Git から稼働・報告を推測しない。
    case "稼働中": return !archived && sessions.some(live);
    case "取り込み待ち": return false;
  }
}

function priority({ snapshot: row, sessions, archived }: BoardRow) {
  const active = archived ? [] : sessions;
  if (row.changes?.conflicts || active.filter(s => !s.parent && live(s)).length > 1) return 1;
  if (active.some(s => s.state === "permission")) return 2;
  if (attention(row)) return 3;
  return active.some(s => s.state === "stale") ? 4 : 5;
}

function normalize(value: string) {
  return value.normalize("NFKC").toLowerCase();
}

function contains(row: BoardRow, project: Project, terms: string[]) {
  const s = row.snapshot;
  const text = normalize([project.name, row.id, s.subject, branchName(s), s.path, s.head, s.target,
    s.targetHead, s.base?.target, s.base?.targetHead, s.originHead, s.integration.firstIncluded, s.integration.mapped,
    labels[s.integration.state], attention(s, row.sessions),
    ...row.sessions.flatMap(a => [products[a.source], states[a.state]])].join(" "));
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
    if (filters.source && !row.sessions.some(session => session.source === filters.source)) return false;
    if (filters.target && (s.target ?? "未設定") !== filters.target) return false;
    if (filters.change !== changes[0] && !(filters.change === "変更あり" ? changed(s) : changeText(s).startsWith(filters.change))) return false;
    if (!contains(row, projects.get(row.projectId)!, terms)) return false;
    projectCounts.set(row.projectId, (projectCounts.get(row.projectId) ?? 0) + 1);
    return !filters.project || row.projectId === filters.project;
  });
  const counts = categories.map(category => pool.filter(row => matches(row, category)).length);
  const rows = pool.filter(row => matches(row, filters.category)).sort((a, b) => {
    const x = a.snapshot, y = b.snapshot;
    const first = filters.order === "優先度順" ? priority(a) - priority(b) :
      filters.order === "件名順" ? subject(x).localeCompare(subject(y), "ja") : 0;
    const time = (row: BoardRow) => row.endedAt ?? (filters.order !== "観測順" ? row.sessions[0]?.at : null) ??
      row.snapshot.observedAt;
    return first || time(b).localeCompare(time(a)) || a.id.localeCompare(b.id);
  });
  if (filters.target) targets.add(filters.target);
  return { projects, targets: [...targets].sort(), projectCounts, counts, rows,
    all: [...projectCounts.values()].reduce((a, b) => a + b, 0) };
}
