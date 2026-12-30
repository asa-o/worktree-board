import type { DatabaseSync } from "node:sqlite";
import { latestLink } from "../progress/store.ts";
import { cleanupBlocker } from "./cleanup.ts";
import type { BoardRow, HistoryActions, Project } from "./model.ts";

// 履歴は表示用の記録。操作の可否は対応する現在の行と最後の関連から求める。
export function historyActions(db: DatabaseSync, place: BoardRow, project: Project, digest?: string | null): HistoryActions | null {
  const s = place.snapshot;
  if (!project.monitoring || place.archived || !s.worktreeId || place.id !== s.worktreeId ||
      s.presence !== "registered") return null;
  const link = latestLink(db, s.worktreeId);
  if (!link) return null;
  const saved = link.snapshot;
  const progress = place.progress;
  const mismatch = link.stale || (link.archived ? !!progress?.task : progress?.task?.taskId !== link.taskId)
    ? "作業または報告の版が変わりました。"
    : !saved || saved.presence !== "registered" || saved.generation !== s.generation ||
      saved.path !== s.path || !s.head || saved.head !== s.head || saved.branch !== s.branch ||
      saved.detached !== s.detached || saved.main !== s.main || saved.bare !== s.bare
    ? "記録時と作業場所、ブランチまたは先端が異なります。"
    : null;
  const result: HistoryActions = { id: link.id, key: link.key, cleanupBlocked: mismatch ?? cleanupBlocker(place, project) };
  if (link.archived) {
    result.undoBlocked = mismatch;
    if (!mismatch && saved) {
      if (!s.changes || !saved.changes || s.prunable || project.issues.length) {
        result.undoBlocked = "ワークツリーの状態を確認できません。再取得してください。";
      } else if (s.locked !== saved.locked || JSON.stringify(s.changes) !== JSON.stringify(saved.changes) ||
          (s.gitChangedAt ?? null) !== (saved.gitChangedAt ?? null)) {
        result.undoBlocked = "保管後にワークツリーが変わりました。";
      } else if (!link.digest && (saved.changes.tracked || saved.changes.untracked)) {
        result.undoBlocked = "保管時の未コミット変更を照合できません。";
      } else if (digest !== undefined && digest !== link.digest) {
        result.undoBlocked = "未コミット変更が保管時と一致することを確認できないため、移動を取り消せません。";
      } else if (progress?.pending || progress?.conflicts || progress?.outdated) {
        result.undoBlocked = "未解決の進捗報告があります。";
      }
    }
  }
  return result;
}
