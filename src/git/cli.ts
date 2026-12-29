import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { worktreeId } from "../contracts.ts";
import { history, lockWriter, openBoard, readScan, StorageError } from "./database.ts";
import { parseConfig, type Integration, type Issue, type Scan } from "./model.ts";
import { reader } from "./read.ts";
import { scan, scanKey } from "./scan.ts";
import { labels, reasons } from "./labels.ts";
import { databasePath } from "./storage.ts";

function issues(list: Issue[]) {
  return list.length ? "  " + list.map(issue => reasons[issue]).join("、") : "";
}

function comparison(git: Integration) {
  if (git.state === "same") return labels.same;
  let evidence = reasons[git.reason];
  if (git.firstIncluded) evidence = "初出 " + git.firstIncluded.slice(0, 12);
  if (git.mapped) evidence += " → " + git.mapped.slice(0, 12);
  const counts = git.ahead === undefined ? "" : `  独自 ${git.ahead}  遅れ ${git.behind}`;
  return labels[git.state] + "（" + evidence + "）" + counts;
}

function print(result: Scan) {
  const date = new Date(result.observedAt).toLocaleString("ja-JP", { dateStyle: "medium", timeStyle: "long" });
  console.log(date, result.scanId, result.partial ? "一部取得不可" : "走査済み");
  for (const repo of result.repositories) {
    console.log(repo.name + issues(repo.issues));
    if (!repo.target && repo.candidates.length) console.log("  比較先候補", repo.candidates.join("、"));
    for (const row of repo.worktrees) {
      const state = { registered: "登録中", unavailable: "取得不可", missing: "所在要確認", ended: "登録終了" }[row.presence];
      const git = row.integration;
      const changes = row.changes
        ? "追跡中 " + row.changes.tracked + "  未追跡 " + row.changes.untracked + "  競合 " + row.changes.conflicts
        : "変更数 取得不可";
      console.log(" ", row.worktreeId ?? "未照合", state + (row.locked ? "・ロック" : ""), row.path);
      console.log("   ", row.branch ?? (row.detached ? "detached HEAD" : "枝なし"), row.head?.slice(0, 12) ?? "—",
        "→", row.target ?? "未設定", row.targetHead?.slice(0, 12) ?? "—", comparison(git),
        changes + issues(row.issues.filter(issue => issue !== git.reason)));
    }
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    config: { type: "string" }, db: { type: "string" }, json: { type: "boolean" }, history: { type: "boolean" },
    "scan-id": { type: "string" }, worktree: { type: "string" }, "timeout-ms": { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("走査  npm run --silent scan -- --config <設定.json> [--db <DB>] [--scan-id <ID>] [--timeout-ms <ミリ秒>] [--json]");
    console.log("履歴  npm run --silent scan -- --history [--db <DB>] [--scan-id <ID> | --worktree <ID>] [--json]");
    return;
  }
  const readOnly = values.history ?? false;
  const config = values.config;
  if (readOnly ? (config || values["timeout-ms"] || (values.worktree && values["scan-id"])) : (!config || values.worktree)) {
    throw new StorageError("走査には --config を、履歴には --history を指定してください");
  }
  const scanId = scanKey.optional().parse(values["scan-id"]);
  const worktree = worktreeId.optional().parse(values.worktree);
  const timeout = z.coerce.number().int().min(1).max(120000).parse(values["timeout-ms"] ?? 10000);
  const repos = config ? parseConfig(JSON.parse(readFileSync(config, "utf8").replace(/^\uFEFF/, "")), dirname(resolve(config))) : [];
  const path = databasePath(values.db, repos, readOnly);
  using writer = readOnly ? undefined : lockWriter(path);
  const db = openBoard(path, readOnly);
  try {
    if (readOnly) {
      const selected = scanId ? readScan(db, scanId) : undefined;
      const results = scanId ? (selected ? [selected] : []) : history(db, worktree);
      if (values.json) console.log(JSON.stringify(results));
      else if (!results.length) console.log("履歴はありません");
      else results.forEach(print);
    } else {
      const result = await scan(db, repos, { git: reader(timeout), ...(scanId ? { scanId } : {}) });
      if (values.json) console.log(JSON.stringify(result));
      else print(result);
      if (result.partial) process.exitCode = 2;
    }
  } finally {
    db.close();
  }
}

main().catch(error => {
  const message = error instanceof StorageError ? error.message :
    "設定、引数または DB を確認してください。使い方は --help で確認できます。";
  console.error(process.argv.includes("--json") ? JSON.stringify({ error: message }) : message);
  process.exitCode = 1;
});
