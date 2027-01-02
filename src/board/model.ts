import type { ActivityEvent, RepositoryId, Source } from "../contracts.ts";
import type { Integration, Issue, Observation } from "../git/model.ts";
import type { Link, Progress, ReportRecord } from "../progress/model.ts";

export type Snapshot = Omit<Observation, "adminDir">;

export interface Project {
  id: RepositoryId;
  name: string;
  path: string;
  target: string | null;
  monitoring: boolean;
  localOnly?: boolean;
  candidates: string[];
  overrides: Record<string, string>;
  issues: Issue[];
  observedAt: string | null;
}

export interface BoardRow {
  id: string;
  projectId: RepositoryId;
  snapshot: Snapshot;
  archived: "ended" | "stopped" | "task" | "manual" | null;
  archiveAction?: "archive" | "restore";
  /** 完了・中止後も現在のワークツリーに関連付いている作業履歴。 */
  alsoCurrent?: true;
  progress?: Progress;
  stalledSince?: string;
  endedAt: string | null;
  sessions: Session[];
}

// セッションは最終通知の降順。監視開始前の作業は先端のコミット日時だけが手がかりになる。
export function lastActivity(row: BoardRow) {
  return [row.progress?.task?.reportedAt, row.sessions[0]?.at, row.snapshot.gitChangedAt]
    .filter((at): at is string => !!at).sort().at(-1) ?? row.snapshot.committedAt;
}

export type Activity = "idle" | "running" | "permission" | "awaiting_answer" | "question_handled" |
  "awaiting_action" | "action_handled" | "stopped" | "interrupted" |
  "failed" | "ended" | "moved" | "stale";

export function isWaiting(state: unknown): state is "awaiting_answer" | "awaiting_action" {
  return state === "awaiting_answer" || state === "awaiting_action";
}

export function isAction(state: unknown): state is "awaiting_action" | "action_handled" {
  return state === "awaiting_action" || state === "action_handled";
}

export function isFollowUp(state: unknown): state is "awaiting_answer" | "awaiting_action" | "question_handled" | "action_handled" {
  return isAction(state) || state === "awaiting_answer" || state === "question_handled";
}

export interface Session {
  source: Source;
  key: string;
  parent: string | null;
  state: Activity;
  /** 稼働・承認要求と同時に表示する、応答途中の質問。 */
  awaitingReply?: boolean;
  questionId?: string;
  at: string;
  missingReport: boolean;
}

export interface ActivityRecord {
  source: Source;
  key: string;
  kind: ActivityEvent["kind"];
  at: string;
  held: "role" | "turn" | "order" | "place" | "closed" | null;
  count: number;
}

export interface Reception {
  enabled: boolean;
  pending: number;
  overdue: boolean;
  invalid: number;
  failure: "registry" | "inbox" | "database" | null;
  sources: Record<Source, {
    lastAt: string | null;
    lastKind: ActivityEvent["kind"] | null;
    lastReportAt: string | null;
    missingReports: number;
    pendingReports: number;
    error: { issue: "write" | "busy" | "timeout" | "registry"; at: string } | null;
  }>;
}

// 最終エラーは診断用に保持し、それより後に同じ製品の通知が届いたら復旧とみなす。
export function currentError({ error, lastAt }: Reception["sources"][Source]) {
  return error && (!lastAt || error.at >= lastAt) ? error : null;
}

export interface Retention {
  events: number;
  diagnostics: number;
}

export interface Memo {
  id: string;
  body: string;
  pinned: boolean;
  updatedAt: string;
  revision: number;
}

export interface Erasure {
  memos: number;
  worktrees: number;
  observations: number;
  events: number;
  tasks: number;
  reports: number;
  pending: number;
  cursors: number;
  confirmation: string;
}

export interface Diagnostics {
  sequence: number;
  inactivityDays: number;
  retention: Retention;
  maintenanceFailed: boolean;
  scanning: boolean;
  failed: boolean;
  partial: boolean;
  observedAt: string | null;
  reception: Reception;
}

export interface Update extends Diagnostics {
  changed?: string[];
}

export interface Board extends Diagnostics {
  projects: Project[];
  rows: BoardRow[];
  totals: { current: number; history: number };
}

export interface Detail {
  residual?: boolean;
  sequence: number;
  resumeHead: string | null;
  historyActions: HistoryActions | null;
  undoArchive: { key: string; taskId: string; revision: number; title: string } | null;
  row: BoardRow;
  events: Snapshot[];
  activity: ActivityRecord[];
  reports: ReportRecord[];
  links: Link[];
}

export interface HistoryActions {
  id: string;
  key: string;
  /** 手動保管でのみ設定。null のとき実行できる。 */
  undoBlocked?: string | null;
  cleanupBlocked: string | null;
}

export interface Recheck {
  observedAt: string;
  target: string;
  targetHead: string | null;
  integration: Integration;
}
