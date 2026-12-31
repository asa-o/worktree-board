import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { worktreeId, type RepositoryId } from "../contracts.ts";
import type { Repository } from "../git/model.ts";
import { inspectRemoval, RemovalBlocked, removeBranch, removeTree } from "../git/remove.ts";
import type { Git } from "../git/read.ts";
import { historyKey } from "../progress/store.ts";
import { cleanupBlocker, cleanupCandidate, integrated, type CleanupItem, type CleanupPreview, type CleanupResult } from "./cleanup.ts";
import { historyActions } from "./history.ts";
import type { Board, BoardRow } from "./model.ts";
import { RequestError } from "./settings.ts";

const ids = z.array(worktreeId).max(100).refine(list => new Set(list).size === list.length);
const selection = z.strictObject({ ids, mode: z.enum(["single", "candidates"]), historyKey: historyKey.optional() })
  .refine(input => input.mode === "single" ? input.ids.length === 1 : input.ids.length > 0 && !input.historyKey);
export const cleanupApproval = z.strictObject({
  confirmation: z.uuid(), branches: ids, includeIgnored: z.boolean(), allowNonCandidate: z.boolean(),
});

interface Target {
  item: CleanupItem;
  signature: string;
  historyKey: string | undefined;
}

function stateKey(row: BoardRow) {
  const s = row.snapshot;
  return JSON.stringify([row.id, row.projectId, s.path, s.generation, s.branch, s.head, s.target, s.targetHead,
    s.base?.target, s.base?.targetHead, row.progress, row.sessions]);
}

function message(error: unknown) {
  return error instanceof RemovalBlocked ? error.message : "Git の登録、ファイルまたは容量を確認できません。再取得してください。";
}

export function removalStore(db: DatabaseSync, git: Git, now: () => number, board: () => Board,
  registered: (id: RepositoryId) => Repository) {
  const plans = new Map<string, { expires: number; targets: Target[] }>();

  function current(id: string, historyKey?: string) {
    const state = board();
    const row = state.rows.find(r => r.id === id);
    const project = row && state.projects.find(p => p.id === row.projectId);
    if (!row || !project) throw new RemovalBlocked("監視中の作業場所が見つかりません。");
    const reception = state.reception;
    const history = historyKey && historyActions(db, row, project);
    const blocked = (historyKey && (!history || history.key !== historyKey)
      ? "保管後に作業が切り替わりました。作業履歴を確認してください。"
      : history ? history.cleanupBlocked : cleanupBlocker(row, project)) ??
      (state.failed || reception.failure || reception.pending || Object.values(reception.sources).some(s => s.error)
        ? "走査または稼働通知の受信状態を確認してください。" : null);
    return { row, project, blocked };
  }

  function verify(id: string, key: string, historyKey?: string) {
    const { row, blocked } = current(id, historyKey);
    if (blocked) throw new RemovalBlocked(blocked);
    if (stateKey(row) !== key) throw new RemovalBlocked("先端、作業または稼働状況が変わりました。もう一度確認してください。");
  }

  async function inspect(id: string, candidatesOnly: boolean, historyKey?: string, signal?: AbortSignal) {
    const { row, project, blocked } = current(id, historyKey);
    const s = row.snapshot;
    const candidate = cleanupCandidate(row, project);
    const item: CleanupItem = {
      id, project: project.name, path: s.path, branch: s.branch, head: s.head, target: s.base?.target ?? s.target,
      stage: row.progress?.task?.stage ?? "unreported", sessions: row.sessions.map(({ source, state }) => ({ source, state })),
      integrated: integrated(s), candidate, canDeleteBranch: false, bytes: null, ignored: 0, examples: [],
      blocked: blocked ?? (candidatesOnly && !candidate ? "削除候補の条件を満たしていません。" : null),
    };
    if (item.blocked) return { item };
    const repo = registered(row.projectId);
    const key = stateKey(row);
    try {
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
        const { item, signature } = await inspect(id, mode === "candidates", historyKey, signal);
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

  async function execute(input: unknown, refresh: (repos: Repository[], removed: Set<string>) => Promise<void>): Promise<CleanupResult> {
    const { confirmation, branches, includeIgnored, allowNonCandidate } = cleanupApproval.parse(input);
    const plan = plans.get(confirmation);
    if (!plan || plan.expires <= now()) throw new RequestError(409, "削除の確認が無効です。もう一度確認してください。");
    if (branches.some(id => !plan.targets.some(t => t.item.id === id && t.item.canDeleteBranch)) ||
        plan.targets.some(t => (t.item.ignored && !includeIgnored) || (!t.item.candidate && !allowNonCandidate))) {
      throw new RequestError(400, "削除するブランチと確認項目を見直してください。");
    }
    plans.delete(confirmation);
    const repos = new Set<Repository>();
    const removed = new Set<string>();
    const results: CleanupResult["results"] = [];
    for (const { item, signature, historyKey } of plan.targets) {
      const id = item.id;
      const result: CleanupResult["results"][number] = { id, removed: false, branchRemoved: false, error: null };
      results.push(result);
      try {
        const { row } = current(id);
        repos.add(registered(row.projectId));
        const fresh = await inspect(id, item.candidate, historyKey);
        if (fresh.item.blocked) throw new RemovalBlocked(fresh.item.blocked);
        if (!fresh.files || fresh.signature !== signature) {
          throw new RemovalBlocked("確認後に作業場所やファイルの状態が変わったため、削除を見送りました。");
        }
        await removeTree(git, fresh.repo, item.path, fresh.files);
        removed.add(id);
        result.removed = true;
        if (branches.some(branch => branch === id)) {
          await removeBranch(git, fresh.repo, fresh.snapshot, fresh.files);
          result.branchRemoved = true;
        }
      } catch (error) {
        result.error = result.removed ? "ワークツリーは削除しました。ブランチは削除できませんでした。Git で確認してください。" :
          error instanceof RemovalBlocked ? error.message : "Git で削除を確認できません。再取得して作業場所を確認してください。";
      }
    }
    try { await refresh([...repos], removed); }
    catch { return { results, refreshFailed: true }; }
    return { results, refreshFailed: false };
  }
  return { preview, execute };
}
