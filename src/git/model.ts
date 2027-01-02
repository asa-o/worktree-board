import { basename, resolve } from "node:path";
import { z } from "zod";
import { worktreeId, type RepositoryId, type WorktreeId } from "../contracts.ts";

export const oid = z.string().regex(/^(?!0+$)(?:[0-9a-f]{40}|[0-9a-f]{64})$/);
export const branch = z.string().min(1).refine(name =>
  !/^-|^refs\/|[\x00-\x20\x7f~^:?*\\[]|\.{2}|@{|\/{2}|(^|\/)\.|\.lock(\/|$)|[./]$/.test(name));

const repository = z.strictObject({
  path: z.string().min(1).refine(path => path.trim() !== "" && !path.includes("\0")),
  name: z.string().trim().min(1).optional(),
  localOnly: z.boolean().optional(),
  target: branch.optional(),
  parents: z.record(branch, branch).default({}),
  worktreeParents: z.record(worktreeId, branch).default({}),
  mappings: z.array(z.strictObject({
    old: oid, mapped: oid, source: z.string().trim().min(1).max(200), confirmedAt: z.iso.datetime(),
  })).default([]).refine(rows => new Set(rows.map(row => row.old)).size === rows.length),
});

export const retention = z.strictObject({
  events: z.int().min(1).max(3650), diagnostics: z.int().min(1).max(3650),
});
export const inactivityDays = z.int().min(1).max(3650);

export function parseConfig(input: unknown, base: string) {
  const config = z.strictObject({ repositories: z.array(repository), retention: retention.optional(),
    inactivityDays: inactivityDays.optional() }).parse(input);
  return config.repositories.map(item => {
    const path = resolve(base, item.path);
    return { ...item, path, name: item.name ?? basename(path) };
  });
}

export type Repository = ReturnType<typeof parseConfig>[number];
export type Issue = "unavailable" | "git" | "timeout" | "too_large" | "invalid_output" |
  "different_repository" | "duplicate" | "unstable" | "index_missing" | "index_locked" |
  "external_filter" | "submodule" | "prunable" | "missing_ref" | "identity_conflict";

export class InspectionError extends Error {
  readonly issue: Issue;
  constructor(issue: Issue) {
    super(issue);
    this.issue = issue;
  }
}

export function issueOf(error: unknown): Issue {
  if (error instanceof InspectionError) return error.issue;
  if (error instanceof z.ZodError) return "invalid_output";
  if (error instanceof Error && "code" in error) return "unavailable";
  throw error;
}

export interface Registration {
  path: string;
  main: boolean;
  bare: boolean;
  locked: boolean;
  prunable: boolean;
  detached: boolean;
  branch: string | null;
  head: string | null;
}

export interface Changes {
  tracked: number;
  staged: number;
  unstaged: number;
  conflicts: number;
  untracked: number;
  renamed: number;
}

export type Integration = {
  state: "same" | "included" | "mapped" | "candidate" | "outside" | "pending";
  reason: "same" | "ancestor" | "mapping" | "tree" | "patches" | "partial" | "merge" | "different" |
    "no_target" | "unborn" | "shallow" | "unrelated" | "bare" | "missing" | "inspecting" | Issue;
  firstIncluded?: string;
  mapped?: string;
  matchedPatches?: number;
  ahead?: number;
  behind?: number;
};

export interface Tracking {
  name: string;
  head: string | null;
  distance?: { ahead: number; behind: number };
}

export interface Inspection extends Registration {
  rootIdentity?: string;
  // 追加前の版1の観測もそのまま読み出す。
  subject?: string | null;
  committedAt?: string;
  base?: { target: string; targetHead: string | null; integration: Integration };
  adminDir: string | null;
  identity: string | null;
  target: string | null;
  targetHead: string | null;
  originHead: string | null;
  // Windows 版のメイン・既定ブランチ。追跡先を決められない場合は null、収集対象外なら省略。
  tracking?: Tracking | null;
  integration: Integration;
  changes: Changes | null;
  reachable: boolean | null;
  issues: Issue[];
}

export interface Discovery {
  config: Repository;
  commonDir: string | null;
  candidates: string[];
  issues: Issue[];
  entries: Inspection[];
  focused?: boolean;
  attempts: number;
}

export interface Observation extends Omit<Inspection, "identity"> {
  gitChangedAt?: string | null;
  worktreeId: WorktreeId | null;
  generation: number | null;
  observedAt: string;
  firstSeen: string | null;
  lastSeen: string | null;
  missingSince: string | null;
  endedAt: string | null;
  presence: "registered" | "unavailable" | "missing" | "ended";
}

export interface RepositoryResult {
  repositoryId: RepositoryId | null;
  name: string;
  path: string;
  commonDir: string | null;
  target: string | null;
  candidates: string[];
  issues: Issue[];
  attempts: number;
  worktrees: Observation[];
}

export interface Scan {
  scanId: string;
  observedAt: string;
  partial: boolean;
  repositories: RepositoryResult[];
}
