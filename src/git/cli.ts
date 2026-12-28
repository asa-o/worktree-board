import { existsSync, lstatSync, mkdirSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { worktreeId } from "../contracts.ts";
import { history, openBoard, readScan, StorageError } from "./database.ts";
import { parseConfig, type Integration, type Issue, type Repository, type Scan } from "./model.ts";
import { reader } from "./read.ts";
import { scan, scanKey } from "./scan.ts";

const labels: Record<Integration["state"], string> = {
  same: "比較先と同じ", included: "履歴内", mapped: "対応表で確認", candidate: "同等の変更候補",
  outside: "履歴外", pending: "判定保留",
};

const reasons: Record<Integration["reason"], string> = {
  same: "同じ先端", ancestor: "祖先", mapping: "旧IDが一致", tree: "同じツリー", patches: "全パッチ一致",
  partial: "一部のパッチが一致", merge: "マージを含む", different: "先端が未包含",
  no_target: "比較先未設定", unborn: "初回コミット前", shallow: "浅い履歴", unrelated: "共通祖先不明",
  bare: "bare 管理元", missing: "一覧に登録なし", git: "Git 取得失敗", timeout: "時間切れ", too_large: "出力上限超過",
  invalid_output: "Git 出力不正", different_repository: "管理先不一致", duplicate: "重複登録", unavailable: "取得不可",
  unstable: "走査中に変化", index_missing: "index 不在", index_locked: "index 更新中", external_filter: "外部フィルター",
  submodule: "サブモジュールあり", prunable: "所在要確認", missing_ref: "比較先不在", identity_conflict: "管理先の重複",
};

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

// 出力先の既存の親を実体パスで確認してからディレクトリを作る。
function databasePath(option: string | undefined, repositories: Repository[], readOnly: boolean) {
  if (option === ":memory:" && !readOnly) return option;
  const file = resolve(option ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "WorktreeBoard", "board.sqlite"));
  const refuse = () => { throw new StorageError("DB にはリポジトリ外のローカルファイルを指定してください"); };
  if (/^[/\\]{2}/.test(file)) refuse();
  for (const path of [file, file + "-wal", file + "-shm", file + "-journal"]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) refuse();
  }
  let parent = dirname(file);
  while (!existsSync(parent)) {
    if (dirname(parent) === parent) refuse();
    parent = dirname(parent);
  }
  for (let dir = realpathSync.native(parent); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git")) || (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")))) refuse();
    if (dirname(dir) === dir) break;
  }
  for (const repo of repositories) {
    const rel = relative(repo.path, file);
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) refuse();
  }
  if (!readOnly) mkdirSync(dirname(file), { recursive: true });
  return file;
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
  const db = openBoard(databasePath(values.db, repos, readOnly), readOnly);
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
