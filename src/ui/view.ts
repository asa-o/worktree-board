import { isWaiting, lastActivity, type Activity, type Board, type BoardRow, type Project, type Session, type Snapshot } from "../board/model.ts";
import { cleanupCandidate } from "../board/cleanup.ts";
import type { ActivityEvent, BoardReport, Stage } from "../contracts.ts";
import type { Reporter } from "../progress/model.ts";
import { labels, reasons } from "../git/labels.ts";

export const categories = ["すべて", "要確認", "稼働中", "取り込み待ち", "履歴内", "削除候補"] as const;
export type Category = typeof categories[number];
export const scopes = ["すべて", "メインのみ", "追加のみ"] as const;
export const changes = ["すべての変更", "変更あり", "変更なし", "競合", "取得不可"] as const;
export const orders = ["要確認を優先", "最終活動順", "件名順"] as const;
export const products = { claude: "Claude Code", codex: "Codex", user: "利用者" };
export const stages: Record<Stage, string> = {
  unreported: "未報告", researching: "調査中", designing: "設計中", implementing: "実装中",
  awaiting_test: "検証待ち", testing: "検証中", awaiting_review: "レビュー待ち", reviewing: "レビュー中",
  awaiting_merge: "取り込み待ち", on_hold: "保留", done: "完了", cancelled: "中止",
};
export const results: Record<NonNullable<BoardReport["verification"]>["status"], string> = {
  unreported: "未報告", not_run: "未実施", running: "実行中", passed: "成功", failed: "失敗", partial: "一部のみ",
};
export const states: Record<Activity, string> = {
  idle: "待機", running: "処理中", permission: "承認要求", awaiting_answer: "回答待ち", question_handled: "対応済み",
  awaiting_action: "操作待ち", action_handled: "対応済み",
  stopped: "応答終了", interrupted: "中断",
  failed: "応答エラー", ended: "セッション終了", moved: "移動済み", stale: "更新途絶",
};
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

export function isMain(row: Snapshot) {
  return row.main && !row.bare;
}

// 作業場所の種類と比較先は独立。別のブランチが同じコミットを指す場合は通常の比較を行う。
export function isTargetBranch(row: Snapshot) {
  return row.branch !== null && row.branch === row.target;
}

export function comparisonState(row: Snapshot) {
  if (row.bare) return "bare";
  return isTargetBranch(row) && row.integration.state === "same" ? "reference" : row.integration.state;
}

const comparisonLabels = { ...labels, reference: "基準ブランチ", bare: "bare 管理元" };

export function comparisonLabel(row: Snapshot) {
  return comparisonLabels[comparisonState(row)];
}

export function included(row: Snapshot) {
  return ["included", "mapped", "same"].includes(comparisonState(row));
}

export function changed(row: Snapshot) {
  return row.changes ? row.changes.tracked + row.changes.untracked : null;
}

export function changeText(row: Snapshot) {
  if (row.bare) return "対象外";
  if (row.integration.reason === "inspecting") return "取得中";
  const count = changed(row);
  if (row.changes?.conflicts) return "競合 " + row.changes.conflicts + "件";
  return count === null ? "取得不可" : count ? "変更あり " + count + "件" : "変更なし";
}

export function live(s: Session) {
  return s.state === "running" || s.state === "permission";
}

export function sessionStates(s: Session): Activity[] {
  return s.awaitingReply ? [s.state, "awaiting_answer"] : [s.state];
}

export function primary(sessions: Session[]) {
  return sessions.find(s => s.state === "permission") ?? sessions.find(s => s.awaitingReply) ?? sessions.find(s => !s.parent && live(s)) ??
    sessions.find(live) ?? sessions.find(s => isWaiting(s.state)) ?? sessions.find(s => !s.parent) ?? sessions[0];
}

export function attention(row: Snapshot, sessions: Session[] = []) {
  if (row.integration.reason === "inspecting") return "";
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

export function latest(row: BoardRow) {
  return row.endedAt ?? lastActivity(row);
}

export function activitySource(row: BoardRow, at: string) {
  if (at === row.endedAt) return row.archived === "task" ? "保管" : "登録終了";
  if (at === row.progress?.task?.reportedAt) return "進捗報告";
  if (at === row.snapshot.gitChangedAt) return "Git の変化を検出";
  if (at === row.sessions[0]?.at) return "エージェントの活動";
  return "先端のコミット";
}

export function title(row: BoardRow) {
  return row.progress?.task?.title ?? subject(row.snapshot);
}

export function concern({ snapshot: s, archived, sessions, progress, stalledSince }: BoardRow): [number, string] {
  const task = progress?.task;
  const active = archived ? [] : sessions;
  if (progress?.conflicts) return [1, "報告の競合"];
  if (s.changes?.conflicts || active.filter(a => !a.parent && live(a)).length > 1) return [1, attention(s, active)];
  if (task?.verification?.status === "failed") return [1, "検証失敗"];
  if (progress?.pending) return [2, "関連付け待ち"];
  if (active.some(a => a.state === "permission")) return [2, "元の製品で承認を確認"];
  if (active.some(a => a.state === "awaiting_action")) return [2, "Codex で必要な操作を確認"];
  const asking = active.find(a => a.awaitingReply || a.state === "awaiting_answer");
  if (asking) return [2, asking.source === "codex" ? "Codex の質問を確認" : "Claude の質問を確認"];
  if (task?.stage === "awaiting_merge") return [2, included(s) ? "取り込みを確認・完了報告待ち" : "取り込み待ち"];
  if (task?.stage === "awaiting_review" || task?.stage === "on_hold") return [2, task.next ?? stages[task.stage]];
  if (task?.stage === "done" && s.integration.state === "outside") return [2, "完了報告後も履歴外"];
  if (progress?.outdated) return [3, "先端を照合できない報告あり"];
  if (task && s.head && task.head !== s.head) return [3,
    task.worktreeId === s.worktreeId ? "報告後にコミットあり" : "報告先と異なる先端"];
  const issue = attention(s);
  if (issue) return [3, issue];
  if (active.some(a => a.missingReport)) return [4, "今回の報告なし"];
  if (stalledSince) return [4, "長期停滞"];
  if (active.some(a => a.state === "stale")) return [4, "更新途絶"];
  return [5, ""];
}

export function branchName(row: Snapshot) {
  return row.branch ?? (row.detached ? "ブランチなし（detached HEAD）" : row.bare ? "bare 管理元" : "ブランチなし");
}

export function subject(row: Snapshot) {
  return row.subject || (row.bare ? "bare 管理元" : row.integration.reason === "unborn" ? "初回コミット前" : "件名なし");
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
