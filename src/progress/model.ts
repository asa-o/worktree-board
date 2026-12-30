import type { BoardReport, Source, TaskId, WorktreeId } from "../contracts.ts";

export type Reason = "revision" | "occupied" | "closed" | "deferred" | "head" | "unavailable" | "turn";
export type Outcome = "accepted" | "conflict" | "pending" | "outdated";
export type Reporter = Source | "user";
export type Decision = "accept" | "keep" | "superseded";

export interface Receipt {
  status: Outcome | "duplicate" | "invalid" | "failed";
  reason?: Reason;
  taskId?: TaskId;
  revision?: number;
  observedAt?: string | null;
}

export type Content = Pick<BoardReport, "title" | "stage" | "next" | "verification" | "head" | "worktreeId"> & {
  source: Reporter;
  session: string | null;
  reportedAt: string;
};

export type Task = Content & {
  taskId: TaskId;
  revision: number;
  closedAt: string | null;
};

export type ReportRecord = Content & {
  requestId: BoardReport["requestId"];
  taskId: TaskId | null;
  expectedRevision: number;
  targetRevision: number;
  requiresResume: boolean;
  revision: number | null;
  status: Outcome;
  reason: Reason | null;
  decision: Decision | null;
  groupSize?: number;
  resolvedAt: string | null;
  adopted: boolean;
  resume: boolean;
};

export interface Link {
  worktreeId: WorktreeId;
  role: "work" | "review";
  branch: string | null;
  startedAt: string;
  endedAt: string | null;
}

export interface Progress {
  task: Task | null;
  conflicts: number;
  pending: number;
  outdated: number;
}
