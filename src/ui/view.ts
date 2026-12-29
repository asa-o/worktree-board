import { type Board, type BoardRow, type Project } from "../board/model.ts";
import { cleanupCandidate } from "../board/cleanup.ts";
import type { ActivityEvent, Stage } from "../contracts.ts";
import type { Reporter } from "../progress/model.ts";


export const categories = ["すべて", "要確認", "稼働中", "取り込み待ち", "履歴内", "削除候補"] as const;
export type Category = typeof categories[number];
export const scopes = ["すべて", "メインのみ", "追加のみ"] as const;
export const changes = ["すべての変更", "変更あり", "変更なし", "競合", "取得不可"] as const;
export * from "../board-view/labels.ts";
export * from "../board-view/local.ts";
import { orders, stages, products, states } from "../board-view/labels.ts";
import { attention, branchName, changed, changeText, comparisonLabel, concern, included, isMain, latest, live, sessionStates, title } from "../board-view/local.ts";
export const notifications: Record<ActivityEvent["kind"], string> = {
  "session.started": "セッション開始", "session.ended": "セッション終了", "turn.started": "処理開始",
  "turn.stopped": "応答終了", "turn.question": "質問を残して終了", "turn.interrupted": "中断", "turn.failed": "応答エラー", "tool.used": "ツール実行",
  "question.asked": "質問を表示して処理を継続", "question.waiting": "質問で処理を一時停止", "question.resolved": "回答待ちを解除",
  "turn.action": "操作を依頼して終了（推定）",
  "tool.failed": "ツールエラー", "permission.requested": "承認の照会", "child.started": "子の開始", "child.stopped": "子の終了",
};
export interface Filters {
  history: boolean;
  scope: typeof scopes[number];
  project: string;
  query: string;
  source: Reporter | "";
  stage: Stage | "";
  category: Category;
  change: typeof changes[number];
  target: string;
  order: typeof orders[number];
}
export const initial: Filters = {
  history: false, scope: scopes[0], project: "", query: "", source: "", stage: "", category: "すべて", change: changes[0], target: "", order: orders[0],
};

export function loadFilters(): Filters {
  try {
    const input = JSON.parse(localStorage.getItem("board.filters") ?? "null");
    if (input?.order === "優先度順") input.order = "要確認を優先";
    if (input?.order === "観測順") input.order = "最終活動順";
    if (input && categories.includes(input.category) && changes.includes(input.change) && orders.includes(input.order) &&
      ["project", "query", "target"].every(key => typeof input[key] === "string") &&
      ["", ...Object.keys(products)].includes(input.source ?? "") && ["", ...Object.keys(stages)].includes(input.stage ?? "") &&
      typeof input.history === "boolean") {
      // 旧画面は未操作でも main: false を保存していた。ほかの絞り込みだけを引き継ぐ。
      const { main, scope, ...rest } = input;
      return { ...initial, ...rest, scope: scopes.includes(scope) ? scope : initial.scope,
        category: input.history && input.category === "削除候補" ? "すべて" : input.category };
    }
  } catch { /* 保存を許可していないブラウザでも表示できる。 */ }
  return initial;
}

const date = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "long" });
const day = new Intl.DateTimeFormat("ja-JP", { month: "numeric", day: "numeric" });
const time = new Intl.DateTimeFormat("ja-JP", { hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
export function stamp(at: string) { return date.format(new Date(at)); }
export function monthDay(at: string) { return day.format(new Date(at)); }
export function clock(at: string) { return time.format(new Date(at)); }

function matches(item: BoardRow, category: Category, project: Project) {
  const { snapshot: row, sessions, archived } = item;
  switch (category) {
    case "すべて": return true;
    case "要確認": return concern(item)[0] < 5;
    case "履歴内": return included(row);
    case "削除候補": return cleanupCandidate(item, project);
    // Git から稼働・報告を推測しない。
    case "稼働中": return !archived && sessions.some(live);
    case "取り込み待ち": return item.progress?.task?.stage === "awaiting_merge" && !included(row);
  }
}

function normalize(value: string) {
  return value.normalize("NFKC").toLowerCase();
}

function contains(row: BoardRow, project: Project, terms: string[]) {
  const s = row.snapshot;
  const task = row.progress?.task;
  const text = normalize([project.name, row.id, s.worktreeId, s.subject, branchName(s), s.path, s.head, s.target,
    task?.title, task?.next, task?.taskId, task?.head, task && products[task.source], stages[task?.stage ?? "unreported"],
    task?.verification?.checked, task?.verification?.remaining, concern(row)[1],
    s.targetHead, s.base?.target, s.base?.targetHead, s.originHead, s.integration.firstIncluded, s.integration.mapped,
    isMain(s) ? "メイン" : "", comparisonLabel(s), attention(s, row.sessions),
    ...row.sessions.flatMap(a => [products[a.source], ...sessionStates(a).map(state => states[state])])].join(" "));
  return terms.every(term => text.includes(term));
}

export function select(board: Board, filters: Filters) {
  const projects = new Map(board.projects.map(p => [p.id, p]));
  const terms = normalize(filters.query).trim().split(/\s+/);
  const inView = board.rows.filter(({ snapshot: s }) =>
    filters.scope === "すべて" || (!s.bare && s.main === (filters.scope === "メインのみ")));
  const targets = new Set(inView.map(r => r.snapshot.target ?? "未設定"));
  const projectCounts = new Map<string, number>();
  const pool = inView.filter(row => {
    const s = row.snapshot;
    const task = row.progress?.task;
    if (filters.source && !(task ? task.source === filters.source : row.sessions.some(session => session.source === filters.source))) return false;
    if (filters.stage && (task?.stage ?? "unreported") !== filters.stage) return false;
    if (filters.target && (s.target ?? "未設定") !== filters.target) return false;
    if (filters.change !== changes[0] && !(filters.change === "変更あり" ? changed(s) : changeText(s).startsWith(filters.change))) return false;
    if (!contains(row, projects.get(row.projectId)!, terms)) return false;
    projectCounts.set(row.projectId, (projectCounts.get(row.projectId) ?? 0) + 1);
    return !filters.project || row.projectId === filters.project;
  });
  const counts = categories.map(category => pool.filter(row => matches(row, category, projects.get(row.projectId)!)).length);
  const rows = pool.filter(row => matches(row, filters.category, projects.get(row.projectId)!)).sort((a, b) => {
    const first = filters.order === "要確認を優先" ? concern(a)[0] - concern(b)[0] :
      filters.order === "件名順" ? title(a).localeCompare(title(b), "ja") : 0;
    return first || (latest(b) ?? "").localeCompare(latest(a) ?? "") ||
      Number(isMain(b.snapshot)) - Number(isMain(a.snapshot)) ||
      a.id.localeCompare(b.id);
  });
  if (filters.target) targets.add(filters.target);
  return { projects, targets: [...targets].sort(), projectCounts, counts, rows,
    all: [...projectCounts.values()].reduce((a, b) => a + b, 0) };
}
