import type { Stage } from "../contracts.ts";
import { isWaiting, type BoardRow, type Project, type Session, type Snapshot } from "./model.ts";

// 画面の絞り込みとサーバーの再判定で同じ基準を使う。無視ファイルと容量は確認時だけ調べる。
export function integrated(s: Snapshot) {
  return !!s.targetHead && !!s.target && s.branch !== s.target &&
    ["same", "included"].includes(s.integration.state) &&
    (!s.base || (!!s.base.targetHead && ["same", "included"].includes(s.base.integration.state)));
}

export function cleanupBlocker(row: BoardRow, project: Project) {
  const { snapshot: s, progress } = row;
  if (s.main || s.bare || project.path === s.path) return "メインとプロジェクトの登録先は削除できません。";
  if (row.archived || !project.monitoring || !s.worktreeId || row.id !== s.worktreeId ||
      s.presence !== "registered" || s.prunable) return "登録中の追加ワークツリーだけが対象です。";
  if (s.locked) return "ワークツリーがロックされています。";
  if (s.branch && (s.branch === s.target || s.branch === project.target)) return "比較先のブランチを使用中です。";
  if (s.issues.length || project.issues.length || !s.head || !s.changes) return "Git の状態を確認できません。再取得してください。";
  if (s.changes.tracked || s.changes.untracked || s.changes.conflicts) return "未コミットの変更、競合、または未追跡のファイルがあります。";
  if (s.detached && !s.reachable) return "先端を保持するローカルブランチかタグが必要です。";
  if (row.sessions.some(s => s.awaitingReply || isWaiting(s.state) || ["running", "permission", "idle", "stale"].includes(s.state))) {
    return "処理中、回答待ち、操作待ち、承認要求、待機中、または更新が途絶えたセッションがあります。";
  }
  if (progress?.pending || progress?.conflicts || progress?.outdated) return "未解決の進捗報告があります。";
  return null;
}

export function cleanupCandidate(row: BoardRow, project: Project) {
  const task = row.progress?.task;
  return !cleanupBlocker(row, project) && integrated(row.snapshot) && task?.stage === "done" &&
    !!task.closedAt && task.head === row.snapshot.head && task.verification?.status !== "failed" &&
    task.verification?.status !== "running" && row.sessions.length > 0 && row.sessions.every(s => !s.missingReport);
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
  candidate: boolean;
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

export interface CleanupResult {
  results: { id: string; removed: boolean; branchRemoved: boolean; error: string | null }[];
  refreshFailed: boolean;
}
