import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { openBoard } from "../src/git/database.ts";
import { parseConfig } from "../src/git/model.ts";
import { reader, type Git } from "../src/git/read.ts";
import { scan } from "../src/git/scan.ts";
import { createLab } from "../src/probe/lab.ts";

export function gitLab(t: TestContext) {
  const lab = createLab();
  const db = openBoard(":memory:");
  t.after(() => { db.close(); lab.close(); });
  const git = (cwd: string, ...args: string[]) =>
    execFileSync("git", ["-c", "user.name=Board", "-c", "user.email=board@example.invalid", ...args],
      { cwd, env: lab.env, encoding: "utf8", windowsHide: true, stdio: ["ignore", "pipe", "pipe"], timeout: 10000 }).trim();
  const commit = (cwd: string, file: string, text = file) => {
    writeFileSync(join(cwd, file), text + "\n");
    git(cwd, "add", "--", file);
    git(cwd, "commit", "-qm", "試験 " + text);
    return git(cwd, "rev-parse", "HEAD");
  };
  const configs = (...repos: Record<string, unknown>[]) =>
    parseConfig({ repositories: repos.map(r => ({ path: lab.main, target: "main", ...r })) }, lab.root);
  const run = reader(10000, lab.env);
  async function check(config: Record<string, unknown> = {}, options: { seconds?: number; git?: Git } = {}) {
    const result = await scan(db, configs(config), {
      git: options.git ?? run, now: () => new Date(Date.UTC(2026, 11, 29, 0, 0, options.seconds ?? 0)),
    });
    const repo = result.repositories[0]!;
    return { ...repo, partial: result.partial, linkedRow: repo.worktrees.find(w => w.path === lab.linked)!,
      mainRow: repo.worktrees.find(w => w.main)! };
  }
  return { ...lab, db, git, commit, configs, run, check };
}
