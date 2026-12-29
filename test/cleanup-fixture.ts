import assert from "node:assert/strict";
import { join } from "node:path";
import type { TestContext } from "node:test";
import { applyEvents } from "../src/activity/store.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { applyReport } from "../src/progress/store.ts";
import { gitLab } from "./git-lab.ts";

export async function cleanupLab(t: TestContext, complete = false) {
  const lab = gitLab(t);
  const { main, db, run, check, git, configs, root } = lab;
  const extra = join(root, "追加 作業 2");
  if (complete) git(main, "worktree", "add", "-q", "-b", "feature/extra", extra);
  const { worktrees, linkedRow, mainRow } = await check();
  let now = Date.now();
  if (complete) {
    for (const [i, tree] of worktrees.entries()) {
      if (tree.main) continue;
      const at = new Date(now).toISOString();
      const worktreeId = tree.worktreeId!;
      applyEvents(db, [{ schemaVersion: 1, worktreeId, source: "codex", eventId: `evt_stop_${i}`,
        kind: "session.ended", sessionKey: `session_end_${i}`, observedAt: at }]);
      const report = applyReport(db, "codex", { create: true, expectedRevision: 0, worktreeId, head: tree.head,
        requestId: "req_complete_" + i, title: "片付け試験 " + i, stage: "done" }, at, tree.head);
      assert.equal(report.status, "accepted");
    }
  }
  const config = settings();
  config.save(configs({}));
  const service = boardService(db, config, run, { now: () => now });
  return { ...lab, service, config, extra, advance: (ms: number) => { now += ms; }, id: linkedRow.worktreeId!,
    mainId: mainRow.worktreeId!, ids: worktrees.filter(w => !w.main).map(w => w.worktreeId!) };
}
