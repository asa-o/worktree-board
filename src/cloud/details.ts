import type { Board, BoardRow } from "../board/model.ts";
import { latest } from "../board-view/local.ts";
import { extra, type Extra } from "../cloud-contract/progress.ts";
import type { Row } from "../cloud-contract/sync.ts";

function detail(item: BoardRow, placeId: string): Extra {
  const { snapshot: s, sessions, progress } = item;
  const last = latest(item) ?? null;
  const activity: Extra["activity"] = [];
  for (const a of sessions) {
    const found = activity.find(e => e.state === a.state && e.source === a.source &&
      e.child === !!a.parent && e.awaitingReply === !!a.awaitingReply);
    if (found) { found.count++; if (a.at > found.at) found.at = a.at; }
    else activity.push({ state: a.state, source: a.source, child: !!a.parent, count: 1, at: a.at, awaitingReply: !!a.awaitingReply });
  }
  const question = sessions.find(a => a.awaitingReply || a.state === "awaiting_answer");
  return extra.parse({
    placeId, activity, last, detached: s.detached,
    basis: !last ? "unknown" : last === progress?.task?.reportedAt ? "report" :
      last === s.gitChangedAt ? "git" : last === sessions[0]?.at ? "activity" : "commit",
    wait: sessions.some(a => a.state === "awaiting_action") ? "action" : question?.source ?? null,
    ahead: s.integration.ahead ?? null, behind: s.integration.behind ?? null,
    tracking: !s.originHead || !s.targetHead ? "unknown" : s.originHead === s.targetHead ? "same" : "different",
  });
}

export function details(board: Board, project: string, rows: Row[], identify: (id: string) => string) {
  const map = new Map(board.rows.filter(r => r.projectId === project && !r.archived && r.snapshot.worktreeId)
    .map(r => [identify(r.snapshot.worktreeId!), r]));
  return rows.map(r => detail(map.get(r.placeId)!, r.placeId));
}
