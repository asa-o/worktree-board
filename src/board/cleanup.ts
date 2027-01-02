import { reasons } from "../git/labels.ts";
import type { Stage } from "../contracts.ts";
import { currentError, type Board, type BoardRow, type Project, type Session, type Snapshot } from "./model.ts";

// 個別の比較先が設定されていても、削除の基準はプロジェクトの本流。
export function integrated(s: Snapshot) {
  const base = s.base ?? s;
  return !!base.target && !!base.targetHead && ["same", "included"].includes(base.integration.state);
}

export function cleanupBlocker(row: BoardRow, project: Project) {
  const s = row.snapshot;
  if (s.main || s.bare || project.path === s.path) return "メインとプロジェクトの登録先は削除できません。";
  if (row.archived || !project.monitoring || !s.worktreeId || row.id !== s.worktreeId ||
      s.presence !== "registered" || s.prunable) return "登録中の追加ワークツリーだけが対象です。";
  if (s.locked) return "ワークツリーがロックされています。";
  if (!s.head || !s.changes) {
    const detail = s.issues.map(issue => reasons[issue]).join("、");
    return `未コミット変更の有無を確認できません${detail ? "（" + detail + "）" : ""}。Git の状態を再取得してください。`;
  }
  if (s.changes.tracked || s.changes.untracked || s.changes.conflicts) return "未コミットの変更、競合、または未追跡のファイルがあります。";
  const base = s.base ?? s;
  if (!base.target) return "比較先が未設定です。プロジェクト設定で基準ブランチを指定してください。";
  if (project.target && project.target !== base.target) return "基準ブランチが変わりました。再取得してください。";
  if (!base.targetHead || base.integration.state === "pending") {
    return `基準ブランチ「${base.target}」への取り込みを確認できません（${reasons[base.integration.reason]}）。`;
  }
  if (!integrated(s)) return `基準ブランチ「${base.target}」に未取り込みのコミットがあります。`;
  return null;
}

export function cleanupCandidate(row: BoardRow, project: Project) {
  return !cleanupBlocker(row, project);
}

const active: Partial<Record<Session["state"], string>> = {
  running: "処理中", permission: "承認要求中", awaiting_answer: "回答待ち",
  awaiting_action: "操作待ち", idle: "待機中", stale: "更新途絶",
};
const problems = {
  registry: "登録情報の更新失敗", inbox: "受信箱の読み取り失敗", database: "データベースへの保存失敗",
  write: "受信箱への保存失敗", busy: "同時受信の待機時間超過", timeout: "受信時間超過",
};

export function cleanupWarnings(row: BoardRow, project: Project, { failed, reception }: Pick<Board, "failed" | "reception">) {
  const { snapshot: s, progress, sessions } = row;
  const task = progress?.task;
  const warnings = new Set<string>();
  if (s.branch && (s.branch === s.target || s.branch === project.target)) {
    warnings.add("比較先の作業フォルダです。ブランチは残ります。");
  }
  if (s.base && !["same", "included"].includes(s.integration.state)) {
    warnings.add(`個別の比較先「${s.target}」への取り込みは確認できていません。`);
  }
  if (s.issues.length || project.issues.length || failed) warnings.add("直近の Git 走査に失敗した項目があります。");
  if (!task?.closedAt || task.stage !== "done") warnings.add("作業の完了報告がありません。");
  else if (task.head !== s.head) warnings.add("完了報告後に先端が変わっています。");
  if (task?.verification?.status === "running") warnings.add("検証が進行中です。");
  if (task?.verification?.status === "failed") warnings.add("検証に失敗しています。");
  if (progress?.pending || progress?.conflicts || progress?.outdated) warnings.add("未解決の進捗報告があります。");
  if (!sessions.length) warnings.add("稼働通知がなく、作業の終了を確認できません。");
  for (const session of sessions) {
    const product = session.source === "codex" ? "Codex" : "Claude Code";
    const state = active[session.state];
    if (state) warnings.add(`${product} ・ ${state}`);
    if (session.awaitingReply) warnings.add(`${product} ・ 回答待ち`);
    if (session.missingReport) warnings.add(`${product} の進捗報告が届いていません。`);
  }
  if (reception.failure) warnings.add(`稼働通知を確認できません（${problems[reception.failure]}）。`);
  if (reception.pending) warnings.add(`受信箱に未処理の通知が ${reception.pending} 件あります。`);
  for (const source of ["claude", "codex"] as const) {
    const error = currentError(reception.sources[source]);
    if (error) warnings.add(`${source === "codex" ? "Codex" : "Claude Code"} の稼働通知にエラーがあります（${problems[error.issue]}）。`);
  }
  return [...warnings];
}

export interface CleanupItem {
  id: string;
  project: string;
  path: string;
  branch: string | null;
  head: string | null;
  stage: Stage;
  sessions: Pick<Session, "source" | "state">[];
  target: string | null;
  integrated: boolean;
  warnings: string[];
  residual?: boolean;
  files?: number;
  canDeleteBranch: boolean;
  bytes: number | null;
  ignored: number;
  examples: string[];
  blocked: string | null;
}

export interface CleanupPreview {
  items: CleanupItem[];
  confirmation: string | null;
}

export interface CleanupJob {
  id: string;
  phase: "waiting" | "checking" | "removing" | "refreshing" | "done" | "failed";
  completed: number;
  total: number;
  result?: CleanupResult;
}

export interface CleanupResult {
  results: { id: string; removed: boolean; branchRemoved: boolean; partial?: boolean; failed?: boolean; error: string | null }[];
  refreshFailed: boolean;
}
