import { z } from "zod";
import type { Board } from "../board/model.ts";

export const version = 1;
export const maxRequest = 32 * 1024;
export const maxResponse = 4 * 1024 * 1024;
const base = { version: z.literal(version), id: z.int().positive() };
export const request = z.discriminatedUnion("op", [
  z.strictObject({ ...base, op: z.literal("hello"), args: z.strictObject({}) }),
  z.strictObject({ ...base, op: z.literal("list_places"), args: z.strictObject({}) }),
  z.strictObject({ ...base, op: z.literal("rescan"), args: z.strictObject({}) }),
  z.strictObject({ ...base, op: z.literal("add_project"), args: z.strictObject({ path: z.string().min(1).max(4096) }) }),
  z.strictObject({ ...base, op: z.literal("shutdown"), args: z.strictObject({}) }),
]);

export interface Change {
  generation: string;
  sequence: number;
  ids: string[];
}

export function places(board: Board, generation: string, sequence: number, git: boolean) {
  return { generation, sequence, git, node: process.versions.node, sqlite: process.versions.sqlite,
    observedAt: board.observedAt, scanning: board.scanning, failed: board.failed, partial: board.partial,
    projects: board.projects.filter(p => p.monitoring).map(({ id, name, issues }) => ({ id, name, issues })),
    rows: board.rows.map(({ id, projectId, snapshot: s }) => ({
      id, projectId, path: s.path, main: s.main, bare: s.bare, branch: s.branch, head: s.head,
      subject: s.subject?.slice(0, 300), presence: s.presence, changes: s.changes, target: s.target,
      integration: s.integration.state, issues: s.issues,
    })),
  };
}
export type Places = ReturnType<typeof places>;
