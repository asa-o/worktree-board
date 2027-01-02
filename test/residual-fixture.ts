import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { boardService } from "../src/board/service.ts";
import { cleanupLab } from "./cleanup-fixture.ts";

// 実際の Git for Windows で旧版の長いパスの失敗も再現する。すべて一時領域に限定。
export async function longLab(t: TestContext, oldGit: boolean) {
  const lab = await cleanupLab(t);
  const { db, config, run, linked, main, git, commit, id } = lab;
  commit(linked, ".gitignore", "/build/");
  git(main, "merge", "--ff-only", "probe");
  const build = join(linked, "build", "generated", "classes", "sample".repeat(15));
  mkdirSync(build, { recursive: true });
  const file = join(build, "example".repeat(25) + ".class");
  writeFileSync(file, "一時データ");
  const service = boardService(db, config, oldGit ? (cwd, args, mode, input) =>
    run(cwd, mode === "removal" ? ["-c", "core.longpaths=false", ...args] : args, mode, input) : run);
  await service.rescan({});
  return { ...lab, service, file, selection: { mode: "single", ids: [id] }, residual: { mode: "residual", ids: [id] } };
}
