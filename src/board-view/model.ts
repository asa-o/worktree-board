import type { Extra } from "../cloud-contract/progress.ts";
import type { Activity, BoardRow } from "../board/model.ts";
import type { Row } from "../cloud-contract/sync.ts";
import { activitySource, branchName, comparisonState, concern, isMain, latest, mergeReason, title } from "./local.ts";

export type State = Omit<Row["activity"][number], "state"> & { state: Activity; awaitingReply?: boolean };
export interface Reading {
  key: string;
  title: string;
  branch: string | undefined;
  main: boolean;
  git: Row["git"]["state"];
  changes: Row["git"]["changes"];
  stage: NonNullable<Row["task"]>["stage"];
  verification: NonNullable<Row["task"]>["verification"];
  activity: State[];
  priority: number;
  reason: string;
  at: string | undefined;
  basis: string;
}
export const placeKey = (device: string, slot: string, place: string) => [device, slot, place].join("/");

export function fromLocal(row: BoardRow): Reading {
  const task = row.progress?.task, at = latest(row);
  const [priority, reason] = concern(row);
  return {
    key: row.id, title: title(row), branch: branchName(row.snapshot), main: isMain(row.snapshot),
    git: comparisonState(row.snapshot), changes: row.snapshot.changes,
    stage: task?.stage ?? "unreported", verification: task?.verification?.status ?? "unreported",
    activity: row.sessions.map(a => ({ source: a.source, state: a.state, child: !!a.parent, count: 1,
      at: a.at, awaitingReply: !!a.awaitingReply })),
    priority, reason, at, basis: at ? activitySource(row, at) : "不明",
  };
}

const priorityByReason = {
  conflicts: 1, multiple: 1, verification_failed: 1, pending: 2, permission: 2, awaiting_merge: 2,
  awaiting_review: 2, on_hold: 2, outside: 2, outdated: 3, head: 3, git: 3, missing: 4, stalled: 4, stale: 4,
};
const reasons = {
  conflicts: "競合あり", multiple: "複数セッションが稼働中", verification_failed: "検証失敗",
  pending: "関連付け待ち", permission: "承認要求",
  awaiting_review: "レビュー待ち", on_hold: "保留", outside: "完了報告後も履歴外",
  outdated: "先端の照合が必要", head: "報告と異なる先端", git: "Git 要確認",
  missing: "今回の報告なし", stalled: "長期停滞", stale: "更新途絶",
};

// v1 には Git の変化時刻も質問の区別もない。受信・走査日時で活動を補わない。
export function fromShared(device: string, slot: string, r: Row, detail?: Extra): Reading {
  const reason = r.attention === "awaiting_merge" ? mergeReason(r.git.state) : r.attention ? reasons[r.attention] : "";
  const wait = detail?.wait && !["multiple", "conflicts", "pending", "permission", "verification_failed"].includes(r.attention ?? "") ?
    { action: "Codex で必要な操作を確認", codex: "Codex の質問を確認", claude: "Claude の質問を確認" }[detail.wait] : "";
  const at = [...r.activity.map(a => a.at), r.task?.reportedAt ?? ""].sort().at(-1) || undefined;
  return {
    key: placeKey(device, slot, r.placeId), title: r.text?.title ?? "作業場所 " + r.placeId.slice(0, 8),
    branch: r.text?.branch, main: r.main, git: r.git.state, changes: r.git.changes,
    stage: r.task?.stage ?? "unreported", verification: r.task?.verification ?? "unreported",
    activity: detail?.activity ?? r.activity, priority: wait ? 2 : r.attention ? priorityByReason[r.attention] : 5,
    reason: wait || ((r.attention === "on_hold" || r.attention === "awaiting_review") && r.text?.next) || reason,
    at: detail ? detail.last ?? undefined : at, basis: detail ?
      { report: "進捗報告", activity: "エージェントの活動", git: "Git の変化を検出", commit: "先端のコミット", unknown: "不明" }[detail.basis] :
      "報告と稼働のみ",
  };
}

export function compare(a: Reading, b: Reading, order: string) {
  const first = order === "要確認を優先" ? a.priority - b.priority :
    order === "件名順" ? a.title.localeCompare(b.title, "ja") : 0;
  return first || (b.at ?? "").localeCompare(a.at ?? "") || Number(b.main) - Number(a.main) || a.key.localeCompare(b.key);
}

// null は閉じた状態、undefined はまだ何も選んでいない状態。
export function pick(selected: string | null | undefined, visible: boolean, first: string | undefined,
  manual: boolean, wide: boolean) {
  if (!wide || selected === null || visible || (selected !== undefined && !manual)) return selected;
  return first;
}
