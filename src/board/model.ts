import type { ActivityEvent, RepositoryId, Source } from "../contracts.ts";
import type { Integration, Issue, Observation } from "../git/model.ts";

export type Snapshot = Omit<Observation, "adminDir">;

export interface Project {
  id: RepositoryId;
  name: string;
  path: string;
  target: string | null;
  monitoring: boolean;
  candidates: string[];
  overrides: Record<string, string>;
  issues: Issue[];
  observedAt: string | null;
}

export interface BoardRow {
  id: string;
  projectId: RepositoryId;
  snapshot: Snapshot;
  archived: "ended" | "stopped" | null;
  endedAt: string | null;
  sessions: Session[];
}

export type Activity = "idle" | "running" | "permission" | "stopped" | "interrupted" |
  "failed" | "ended" | "moved" | "stale";

export interface Session {
  source: Source;
  key: string;
  parent: string | null;
  state: Activity;
  at: string;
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
  invalid: number;
  failure: "registry" | "inbox" | "database" | null;
  sources: Record<Source, {
    lastAt: string | null;
    lastKind: ActivityEvent["kind"] | null;
    error: { issue: "write" | "busy" | "timeout" | "registry"; at: string } | null;
  }>;
}

export interface Diagnostics {
  sequence: number;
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
  sequence: number;
  row: BoardRow;
  events: Snapshot[];
  activity: ActivityRecord[];
}

export interface Recheck {
  observedAt: string;
  target: string;
  targetHead: string | null;
  integration: Integration;
}
