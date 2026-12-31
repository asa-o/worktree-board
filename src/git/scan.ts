import { createHash, randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { lookupWorktree, readScan, saveScan, sequence } from "./database.ts";
import { discover, type Comparison } from "./inspect.ts";
import type { Discovery, Repository, Scan } from "./model.ts";
import { reader, type Git } from "./read.ts";

export const scanKey = z.string().regex(/^[a-zA-Z0-9_-]{1,100}$/);

export async function scan(db: DatabaseSync, repositories: Repository[], options: {
  git?: Git;
  scanId?: string;
  now?: () => Date;
  focus?: Map<Repository, Set<string>>;
  previous?: Map<Repository, Map<string, Comparison>>;
  trackMain?: boolean;
  removed?: ReadonlySet<string>;
} = {}): Promise<Scan> {
  const scanId = scanKey.parse(options.scanId ?? randomUUID());
  const key = createHash("sha256").update(JSON.stringify(repositories));
  if (options.trackMain) key.update("trackMain");
  const focus = options.focus;
  if (focus?.size) key.update(JSON.stringify(repositories.map(repo => [...(focus.get(repo) ?? [])].sort())));
  const configKey = key.digest("hex");
  const replay = readScan(db, scanId, configKey);
  if (replay) return replay;
  const before = sequence(db);
  const git = options.git ?? reader();
  const seen = new Set<string>();
  const data: Discovery[] = [];
  for (const config of repositories) {
    data.push(await discover(config, git, (common, admin, identity) => lookupWorktree(db, common, admin, identity),
      seen, options.focus?.get(config), options.previous?.get(config), options.trackMain));
  }
  const at = (options.now?.() ?? new Date()).toISOString();
  return saveScan(db, before, scanId, configKey, at, data, options.removed);
}
