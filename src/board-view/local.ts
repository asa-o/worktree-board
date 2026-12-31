import { isWaiting, lastActivity, type Activity, type BoardRow, type Session, type Snapshot } from "../board/model.ts";
import { labels, reasons } from "../git/labels.ts";
import { stages } from "./labels.ts";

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

export const comparisonLabels = { ...labels, reference: "基準ブランチ", bare: "bare 管理元" };

export function comparisonLabel(row: Snapshot) {
  return comparisonLabels[comparisonState(row)];
}

export function integrated(state: ReturnType<typeof comparisonState>) {
  return ["included", "mapped", "same"].includes(state);
}

export function included(row: Snapshot) {
  return integrated(comparisonState(row));
}

export function mergeReason(state: ReturnType<typeof comparisonState>) {
  return integrated(state) ? "取り込みを確認・完了報告待ち" : "取り込み待ち";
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

export function live(s: Pick<Session, "state">) {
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
  if (at === row.endedAt) return row.archived === "ended" ? "登録終了" : "保管";
  if (at === row.progress?.task?.reportedAt) return "進捗報告";
  if (at === row.snapshot.gitChangedAt) return "Git の変化を検出";
  if (at === row.sessions[0]?.at) return "エージェントの活動";
  return "先端のコミット";
}

export function title(row: BoardRow) {
  return row.progress?.task?.title ?? subject(row.snapshot);
}

export function titleLabel({ snapshot: s, progress }: BoardRow) {
  if (s.bare) return "管理用リポジトリ";
  if (progress?.task) return "機能名";
  return s.presence !== "registered" && s.lastSeen ? "最終確認時の件名" : "先端の件名";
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
  if (task?.stage === "awaiting_merge") return [2, mergeReason(comparisonState(s))];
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
