import { createHmac, randomUUID } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { repositoryId, worktreeId, type Source, type WorktreeId } from "../contracts.ts";
import { databasePath, localPath } from "../git/storage.ts";
import type { Project } from "../board/model.ts";

const path = z.string().refine(localPath);
const catalog = z.strictObject({
  salt: z.string().regex(/^[a-f0-9]{64}$/),
  repos: z.array(z.strictObject({
    id: repositoryId, common: path,
    trees: z.array(z.strictObject({ id: worktreeId, path, admin: path, identity: z.string() })),
  })),
});
export type Catalog = z.infer<typeof catalog>;

export function digest(salt: string, ...values: string[]) {
  return createHmac("sha256", salt).update(JSON.stringify(values)).digest("hex");
}

export function pendingId(salt: string, admin: string, identity: string): WorktreeId {
  return `wt_pending_${digest(salt, admin, identity)}`;
}

export function readFile(file: string, limit: number) {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || stat.size > limit) throw new Error("形式を確認できません");
  return JSON.parse(readFileSync(file, "utf8")) as unknown;
}

export function publish(file: string, data: unknown) {
  const temp = join(dirname(file), randomUUID() + ".tmp");
  try {
    writeFileSync(temp, JSON.stringify(data), { flag: "wx", mode: 0o600, flush: true });
    renameSync(temp, file);
  } catch (error) {
    if (lstatSync(temp, { throwIfNoEntry: false })) unlinkSync(temp);
    throw error;
  }
}

export function directory(path: string) {
  if (!lstatSync(path).isDirectory()) throw new Error("保存先を確認できません");
  return path;
}

export function loadCatalog(root: string) {
  if (!localPath(root)) throw new Error("保存先を確認できません");
  const file = databasePath(join(directory(root), "registry.json"), [], true);
  return catalog.parse(readFile(file, 4 * 1024 * 1024));
}

export function writeCatalog(db: DatabaseSync, projects: Project[], root: string) {
  const file = databasePath(join(root, "registry.json"), [], false);
  directory(root);
  for (const name of ["inbox", "cursors", "diagnostics"]) {
    const folder = join(root, name);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    directory(folder);
  }
  const value = catalogFor(db, projects);
  publish(file, value);
  return value;
}

export function catalogFor(db: DatabaseSync, projects: Project[]) {
  const repos = db.prepare("SELECT id, common_dir AS common FROM repositories");
  const trees = db.prepare("SELECT id, path, admin_dir AS admin, identity FROM worktrees " +
    "WHERE repo_id=? AND ended_at IS NULL AND missing_since IS NULL");
  const active = new Set(projects.filter(p => p.monitoring).map(p => p.id));
  return catalog.parse({
    salt: db.prepare("SELECT salt FROM hook_namespace").get()!.salt,
    repos: repos.all().filter(r => active.has(r.id as Project["id"])).map(r => ({ ...r, trees: trees.all(r.id!) })),
  });
}

export const failure = z.strictObject({
  at: z.iso.datetime({ precision: 3 }),
  issue: z.enum(["write", "timeout", "registry", "busy"]),
});

export function recordFailure(root: string, product: Source, issue: z.infer<typeof failure>["issue"]) {
  try {
    const folder = directory(join(directory(root), "diagnostics"));
    publish(join(folder, product + ".json"), { at: new Date().toISOString(), issue });
  } catch { /* 診断先にも書けない場合は標準出力・標準エラーに転記しない。 */ }
}
