import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setTimeout as delay } from "node:timers/promises";
import { z } from "zod";
import { directory, loadCatalog, publish, readFile, recordFailure, type Catalog } from "../activity/files.ts";
import { locate } from "../activity/locate.ts";
import { activityEvent, boardReport, taskId, turnRef, type Source, type WorktreeId } from "../contracts.ts";
import { openBoard } from "../git/database.ts";
import { oid } from "../git/model.ts";
import { read, reader, type Git } from "../git/read.ts";
import { databasePath, localPath } from "../git/storage.ts";
import type { Receipt } from "./model.ts";
import { primaryTask, receipt, sameProject, taskAt, turnOrigin, type Envelope } from "./store.ts";

export const boardContext = z.strictObject({
  turnRef: turnRef.optional(), worktreePath: z.string().max(4096).refine(localPath).optional(), taskId: taskId.optional(),
}).refine(value => !!value.turnRef || !!value.worktreePath);

export async function liveHead(catalog: Catalog, id: WorktreeId, git: Git = reader(1200)) {
  const tree = catalog.repos.flatMap(r => r.trees).find(t => t.id === id);
  if (!tree) return null;
  try {
    if ((await locate(catalog, tree.path))?.worktreeId !== id) return null;
    const head = oid.parse((await read(git, tree.path, "rev-parse", "--verify", "HEAD")).trimEnd());
    return (await locate(catalog, tree.path))?.worktreeId === id ? head : null;
  } catch { return null; }
}

// フック公開直後や集約停止中は、未処理の開始通知からも場所だけを確認する。
function origin(db: DatabaseSync, folder: string, source: Source, ref: string) {
  const saved = () => turnOrigin(db, source, ref)?.worktree_id as WorktreeId | undefined;
  const known = saved();
  if (known) return known;
  for (const name of readdirSync(directory(folder))) {
    if (!name.endsWith(".ready") || name.endsWith(".report.ready")) continue;
    try {
      const event = activityEvent.parse(readFile(join(folder, name), 4096));
      if (event.kind === "turn.started" && !event.uncertain && !event.parentKey && event.source === source && event.turnRef === ref) {
        return event.worktreeId;
      }
    } catch { /* 読み取り中に取り込みが完了した場合は DB で再照合する。 */ }
  }
  return saved();
}

function response(result: Receipt) {
  return result.status === "outdated" ? { ...result, status: "pending" as const } : result;
}

function enqueue(root: string, message: Envelope) {
  try {
    publish(join(directory(join(root, "inbox")), randomUUID() + ".report.ready"), message);
    return true;
  } catch {
    recordFailure(root, message.source, "write");
    return false;
  }
}

// MCP と診断 CLI は読み取り専用で開く。書き込みは集約側だけが行う。
export async function invoke(file: string, source: Source, tool: string, input: unknown, waitMs = 2000) {
  const context = tool === "board_context" && boardContext.safeParse(input).data;
  const report = tool === "board_report" && boardReport.safeParse(input).data;
  const invalid = { status: "invalid" as const };
  if (!context && !report) return invalid;
  const root = file + ".hooks";
  const folder = join(root, "inbox");
  let db: DatabaseSync | undefined;
  try {
    const catalog = loadCatalog(root);
    db = openBoard(databasePath(file, [], true), true);
    if (catalog.salt !== db.prepare("SELECT salt FROM hook_namespace").get()?.salt) return invalid;
    if (report) {
      const saved = receipt(db, source, report);
      if (saved) return response(saved);
    }
    const ref = context ? context.turnRef : report && report.turnRef;
    const from = ref ? origin(db, folder, source, ref) : undefined;
    if (ref && !from) return invalid;
    let worktreeId = report ? report.worktreeId : from;
    if (context && context.worktreePath) {
      worktreeId = (await locate(catalog, context.worktreePath, true).catch(() => undefined))?.worktreeId;
    }
    if (!worktreeId) return invalid;
    if (worktreeId.startsWith("wt_pending_")) return context ? { status: "pending" as const, reason: "discovery" } : invalid;
    if (from && from !== worktreeId && !catalog.repos.some(r =>
      r.trees.some(t => t.id === from) && r.trees.some(t => t.id === worktreeId))) return invalid;
    const task = context ? context.taskId : report && report.taskId;
    if (task && !sameProject(db, worktreeId, task)) return invalid;
    const head = await liveHead(catalog, worktreeId);
    if (!head) return invalid;
    const observedAt = db.prepare("SELECT last_seen FROM worktrees WHERE id=? AND ended_at IS NULL AND missing_since IS NULL")
      .get(worktreeId)?.last_seen;
    if (typeof observedAt !== "string") return invalid;
    if (context) {
      const primary = primaryTask(db, worktreeId);
      const selected = context.taskId ?? primary;
      const summary = selected ? taskAt(db, selected) : null;
      // 別の候補が判断待ちでも、進行中の主作業の続きならこの版で報告できる。
      const continueReport = summary && primary === selected && !summary.closedAt
        ? { taskId: summary.taskId, expectedRevision: summary.revision } : null;
      const pending = db.prepare(`SELECT count(*) n FROM reports WHERE worktree_id=? AND decision IS NULL
        AND status IN ('pending','conflict')`).get(worktreeId)!.n;
      // パスだけの照会では会話を特定しない。受信箱には照合済みのIDだけを渡す。
      if (context.turnRef && context.worktreePath && !enqueue(root, { source, at: new Date().toISOString(),
        observedHead: head, target: { turnRef: context.turnRef, worktreeId } })) return { status: "failed" as const };
      return { status: "ok" as const, worktreeId, observedAt, head, primaryTaskId: primary ?? null,
        taskId: selected ?? null, revision: summary?.revision ?? 0, summary,
        continueReport, needsAssociation: !continueReport,
        differentWorktree: !!summary && summary.worktreeId !== worktreeId,
        headChanged: !!summary && summary.head !== head, pending: Number(pending) };
    }
    if (!report) return invalid;
    if (!enqueue(root, { source, report, at: new Date().toISOString(), observedHead: head })) return { status: "failed" as const };
    const until = performance.now() + Math.min(waitMs, 2000);
    db.exec("PRAGMA busy_timeout=0");
    while (performance.now() < until) {
      await delay(Math.min(50, until - performance.now()));
      try {
        const saved = receipt(db, source, report, false);
        if (saved) return response(saved);
      } catch { /* 公開済み。DB を一時的に読めない場合も保留として返す。 */ }
    }
    return { status: "pending" as const, observedAt };
  } catch {
    return { status: "failed" as const };
  } finally {
    db?.close();
  }
}
