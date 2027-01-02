import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { worktreeId, type RepositoryId } from "../contracts.ts";
import type { Repository } from "../git/model.ts";
import { inspectResidual, removeResidual } from "../git/residual.ts";
import { GitRemovalError } from "../git/read.ts";
import { inspectRemoval, RemovalBlocked, removalState, removeBranch, removeTree } from "../git/remove.ts";
import type { Git } from "../git/read.ts";
import { historyKey } from "../progress/store.ts";
import { cleanupBlocker, cleanupWarnings, integrated, type CleanupItem, type CleanupJob, type CleanupPreview, type CleanupResult } from "./cleanup.ts";
import { historyActions } from "./history.ts";
import type { Board, BoardRow } from "./model.ts";
import { RequestError } from "./settings.ts";

const ids = z.array(worktreeId).max(100).refine(list => new Set(list).size === list.length);
const selection = z.strictObject({ ids, mode: z.enum(["single", "candidates", "residual"]), historyKey: historyKey.optional() })
  .refine(input => input.mode === "single" ? input.ids.length === 1 : !input.historyKey && (input.mode === "residual" ? input.ids.length === 1 : input.ids.length > 0));
export const cleanupApproval = z.strictObject({
  confirmation: z.uuid(), branches: ids, includeIgnored: z.boolean(), allowWarnings: z.boolean(), residual: z.boolean().optional(),
});

interface Target {
  item: CleanupItem;
  signature: string;
  historyKey: string | undefined;
}

function stateKey(row: BoardRow, warnings: string[]) {
  const s = row.snapshot;
  return JSON.stringify([row.id, row.projectId, s.path, s.generation, s.branch, s.head, s.target, s.targetHead,
    s.base?.target, s.base?.targetHead, row.progress, row.sessions, warnings]);
}

function message(error: unknown) {
  if (error instanceof RemovalBlocked || error instanceof GitRemovalError) return error.message;
  switch ((error as NodeJS.ErrnoException)?.code) {
    case "EPERM": case "EACCES": case "EBUSY": return "ファイルが使用中か、アクセス権がありません。";
    case "ENAMETOOLONG": return "ファイルのパスが長すぎます。";
    case "ENOTEMPTY": return "確認したファイル以外の項目が残っています。";
    case "ENOENT": return "確認した場所またはファイルが見つかりません。";
  }
  return "Git の登録、ファイルまたは容量を確認できません。再取得してください。";
}

export function removalStore(db: DatabaseSync, git: Git, now: () => number, board: () => Pick<Board, "rows" | "projects" | "failed" | "reception">,
  registered: (id: RepositoryId) => Repository) {
  const plans = new Map<string, { expires: number; targets: Target[] }>();

  function current(id: string, historyKey?: string, residual = false) {
    const state = board();
    const row = state.rows.find(r => r.id === id);
    const project = row && state.projects.find(p => p.id === row.projectId);
    if (!row || !project) throw new RemovalBlocked("監視中の作業場所が見つかりません。");
    if (residual) {
      if (row.archived !== "ended" || !project.monitoring || row.id !== row.snapshot.worktreeId) {
        throw new RemovalBlocked("監視中のプロジェクトの登録終了履歴を確認してください。");
      }
      return { row, project, blocked: null, warnings: ["登録が消えた後も残っているフォルダです。必要なファイルは先に退避してください。"] };
    }
    const history = historyKey && historyActions(db, row, project);
    const blocked = historyKey && (!history || history.key !== historyKey)
      ? "保管後に作業が切り替わりました。作業履歴を確認してください。"
      : history ? history.cleanupBlocked : cleanupBlocker(row, project);
    const warnings = cleanupWarnings(row, project, state);
    return { row, project, blocked, warnings };
  }

  function verify(id: string, key: string, historyKey?: string) {
    const { row, blocked, warnings } = current(id, historyKey);
    if (blocked) throw new RemovalBlocked(blocked);
    if (stateKey(row, warnings) !== key) throw new RemovalBlocked("先端、作業、稼働状況または注意事項が変わりました。もう一度確認してください。");
  }

  async function inspect(id: string, historyKey?: string, residual = false, signal?: AbortSignal) {
    const { row, project, blocked, warnings } = current(id, historyKey, residual);
    const s = row.snapshot;
    const item: CleanupItem = {
      id, project: project.name, path: s.path, branch: s.branch, head: s.head, target: s.base?.target ?? s.target,
      stage: row.progress?.task?.stage ?? "unreported", sessions: row.sessions.map(({ source, state }) => ({ source, state })),
      integrated: integrated(s), warnings, canDeleteBranch: false, bytes: null, ignored: 0, examples: [],
      blocked, ...(residual && { residual: true }),
    };
    if (item.blocked) return { item };
    const repo = registered(row.projectId);
    const key = stateKey(row, warnings);
    try {
      if (residual) {
        const files = await inspectResidual(db, git, repo, row, signal);
        item.target = files.target;
        item.integrated = true;
        item.bytes = files.bytes;
        item.files = files.files;
        item.ignored = files.ignored;
        item.examples = files.examples;
        if (files.legacy) warnings.push("旧版の履歴です。フォルダの識別情報がないため、作成日時と内容で照合しました。");
        return { item, repo, snapshot: s, files, signature: JSON.stringify([key, item, files.root, files.tip, files.digest]) };
      }
      const files = await inspectRemoval(db, git, repo, s, signal);
      verify(id, key, historyKey);
      item.bytes = files.bytes;
      item.ignored = files.ignored;
      item.examples = files.examples;
      item.canDeleteBranch = files.branchSafe && item.integrated;
      return { item, repo, snapshot: s, files, signature: JSON.stringify([key, item, files]) };
    } catch (error) {
      item.blocked = message(error);
      return { item };
    }
  }

  async function preview(input: unknown, signal?: AbortSignal): Promise<CleanupPreview> {
    const { ids, mode, historyKey } = selection.parse(input);
    const targets: Target[] = [];
    const items: CleanupItem[] = [];
    for (const id of ids) {
      try {
        signal?.throwIfAborted();
        const { item, signature } = await inspect(id, historyKey, mode === "residual", signal);
        signal?.throwIfAborted();
        items.push(item);
        if (signature) targets.push({ item, signature, historyKey });
      } catch (error) {
        if (error instanceof RemovalBlocked) throw new RequestError(409, error.message);
        throw error;
      }
    }
    if (!targets.length) return { items, confirmation: null };
    for (const [key, plan] of plans) if (plan.expires <= now()) plans.delete(key);
    if (plans.size >= 16) plans.delete(plans.keys().next().value!);
    const confirmation = randomUUID();
    plans.set(confirmation, { targets, expires: now() + 5 * 60_000 });
    return { items, confirmation };
  }

  function prepare(input: unknown) {
    const { confirmation, branches, includeIgnored, allowWarnings, residual } = cleanupApproval.parse(input);
    const plan = plans.get(confirmation);
    if (!plan || plan.expires <= now()) throw new RequestError(409, "削除の確認が無効です。もう一度確認してください。");
    if (branches.some(id => !plan.targets.some(t => t.item.id === id && t.item.canDeleteBranch)) ||
        plan.targets.some(t => !!t.item.residual !== !!residual || (t.item.ignored && !includeIgnored) || (t.item.warnings.length && !allowWarnings))) {
      throw new RequestError(400, "削除するブランチと確認項目を見直してください。");
    }
    plans.delete(confirmation);
    return { targets: plan.targets, branches };
  }

  async function execute(plan: ReturnType<typeof prepare>, job: CleanupJob,
    refresh: (repos: Repository[], removed: Set<string>) => Promise<void>): Promise<CleanupResult> {
    const repos = new Set<Repository>();
    const removed = new Set<string>();
    const results: CleanupResult["results"] = [];
    for (const { item, signature, historyKey } of plan.targets) {
      job.phase = "checking";
      job.completed = results.length;
      const id = item.id;
      const result: CleanupResult["results"][number] = { id, removed: false, branchRemoved: false, error: null };
      results.push(result);
      try {
        const { row } = current(id, historyKey, item.residual);
        repos.add(registered(row.projectId));
        const fresh = await inspect(id, historyKey, item.residual);
        if (fresh.item.blocked) throw new RemovalBlocked(fresh.item.blocked);
        if (!fresh.files || fresh.signature !== signature) {
          throw new RemovalBlocked("確認後に作業場所、ファイル、稼働状況または注意事項が変わりました。再確認してください。");
        }
        job.phase = "removing";
        if ("entries" in fresh.files) {
          try {
            await removeResidual(fresh.repo, item.path, fresh.files);
            result.removed = true;
          } catch (error) {
            result.partial = true;
            result.error = "残存フォルダの削除を完了できませんでした。" + message(error) + " 作業履歴から残りを再確認してください。";
          }
          continue;
        }
        try {
          await removeTree(git, fresh.repo, item.path, fresh.files);
        } catch (error) {
          if (error instanceof RemovalBlocked) throw error;
          const state = await removalState(git, fresh.repo, item.path, fresh.files).catch(() => "unknown");
          const reason = message(error);
          if (state === "residual") {
            removed.add(id);
            result.partial = true;
            result.error = "Git 登録削除済み・フォルダ削除失敗。" + reason + " 作業履歴の「残ったフォルダを確認」から再確認できます。";
          } else if (state === "removed") {
            removed.add(id);
            result.removed = true;
            result.error = "登録とフォルダの消失を確認しました。ブランチは削除していません。" + reason;
          } else {
            result.failed = true;
            result.error = reason + (state === "registered" ? " Git 登録は残っています。" :
              " 削除の完了を確認できません。再取得し、Git 登録とフォルダを確認してください。");
          }
          continue;
        }
        removed.add(id);
        result.removed = true;
        if (plan.branches.some(branch => branch === id)) {
          await removeBranch(git, fresh.repo, fresh.snapshot, fresh.files);
          result.branchRemoved = true;
        }
      } catch (error) {
        result.error = (result.removed ? "ワークツリーは削除しました。ブランチは削除できませんでした。" : "") + message(error);
      }
    }
    job.completed = results.length;
    job.phase = "refreshing";
    try { await refresh([...repos], removed); }
    catch { return { results, refreshFailed: true }; }
    return { results, refreshFailed: false };
  }
  return { preview, prepare, execute };
}
