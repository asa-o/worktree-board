import type { RepositoryId } from "../contracts.ts";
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
}

export interface Diagnostics {
  sequence: number;
  scanning: boolean;
  failed: boolean;
  partial: boolean;
  observedAt: string | null;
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
}

export interface Recheck {
  observedAt: string;
  target: string;
  targetHead: string | null;
  integration: Integration;
}
