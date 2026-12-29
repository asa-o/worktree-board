import { isFollowUp, type Board, type BoardRow } from "../board/model.ts";
import { row, textFields, type Field, type Row } from "../cloud-contract/sync.ts";
import { attention, comparisonState, isMain, live } from "../board-view/local.ts";

function reason(item: BoardRow): Row["attention"] {
  const { progress: p, sessions, snapshot: s } = item;
  const task = p?.task;
  if (p?.conflicts || s.changes?.conflicts) return "conflicts";
  if (sessions.filter(a => !a.parent && live(a)).length > 1) return "multiple";
  if (task?.verification?.status === "failed") return "verification_failed";
  if (p?.pending) return "pending";
  if (sessions.some(a => a.state === "permission")) return "permission";
  if (task?.stage === "awaiting_merge" || task?.stage === "awaiting_review" || task?.stage === "on_hold") return task.stage;
  if (task?.stage === "done" && s.integration.state === "outside") return "outside";
  if (p?.outdated) return "outdated";
  if (task && s.head && task.head !== s.head) return "head";
  if (attention(s)) return "git";
  if (sessions.some(a => a.missingReport)) return "missing";
  if (item.stalledSince) return "stalled";
  return sessions.some(a => a.state === "stale") ? "stale" : null;
}

export function extract(board: Board, project: string, allow: Field[], identify: (key: string) => string) {
  const selected = board.projects.find(p => p.id === project && p.monitoring);
  const rows: Row[] = [];
  let omitted = 0;
  let partial = !selected?.observedAt || board.failed || !!selected?.issues.length;
  if (selected) for (const item of board.rows) {
    const { snapshot: s, sessions, progress: p } = item;
    if (item.projectId !== project || item.archived || s.presence === "ended") continue;
    if (!s.worktreeId || s.generation === null || s.integration.reason === "inspecting") { partial = true; continue; }
    const activity: Row["activity"] = [];
    for (const session of sessions) {
      const child = !!session.parent;
      // 質問・操作の依頼はローカル表示に限定。応答途中の入力待ちは共有先で応答終了にしない。
      const state = isFollowUp(session.state) ?
        (session.source === "codex" && session.state === "awaiting_answer" && !session.questionId ? "idle" : "stopped") : session.state;
      const found = activity.find(a => a.source === session.source && a.child === child && a.state === state);
      if (found) {
        found.count++;
        if (session.at > found.at) found.at = session.at;
      } else activity.push({ source: session.source, child, state, at: session.at, count: 1 });
    }
    const t = p?.task, c = s.changes;
    const optional = { title: t?.title, branch: s.branch, target: s.target, next: t?.next,
      checked: t?.verification?.checked, remaining: t?.verification?.remaining };
    const text: Row["text"] = {};
    for (const k of allow) {
      const value = optional[k];
      if (value == null) continue;
      if (textFields[k].safeParse(value).success) text[k] = value;
      else omitted++;
    }
    rows.push(row.parse({
      placeId: identify(s.worktreeId), main: isMain(s), presence: s.presence, observedAt: s.observedAt, activity,
      missingReport: sessions.some(a => a.missingReport), stalled: !!item.stalledSince, attention: reason(item),
      task: t ? { taskId: identify(t.taskId), revision: t.revision, source: t.source,
        stage: t.stage, verification: t.verification?.status ?? "unreported", reportedAt: t.reportedAt } : null,
      issues: { conflicts: p?.conflicts ?? 0, pending: p?.pending ?? 0, outdated: p?.outdated ?? 0 },
      git: { state: comparisonState(s), reason: s.integration.reason,
        headCheck: !t || !s.head ? "unknown" : t.head === s.head ? "same" :
          t.worktreeId === s.worktreeId ? "changed" : "otherPlaceChanged",
        changes: c && { tracked: c.tracked, staged: c.staged, unstaged: c.unstaged, untracked: c.untracked,
          renamed: c.renamed, conflicts: c.conflicts } },
      ...(Object.keys(text).length ? { text } : {}),
    }));
  }
  return { rows, omitted, partial };
}
