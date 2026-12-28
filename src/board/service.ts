import { EventEmitter } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { repositoryId, worktreeId, type RepositoryId } from "../contracts.ts";
import { comparator } from "../git/compare.ts";
import { canonical } from "../git/inspect.ts";
import { branch, issueOf, parseConfig, type Repository } from "../git/model.ts";
import { parseRefs } from "../git/parse.ts";
import { read, reader, type Git } from "../git/read.ts";
import { scan } from "../git/scan.ts";
import type { Board, Detail, Diagnostics, Recheck } from "./model.ts";
import { readState, timeline } from "./queries.ts";
import { localPath, RequestError, type Settings } from "./settings.ts";

const name = z.string().trim().min(1).max(100);
const registration = z.strictObject({
  path: z.string().trim().max(4096).refine(localPath), name: name.optional(), target: branch.optional(),
});
const update = z.union([
  z.strictObject({ monitoring: z.literal(false) }),
  z.strictObject({ name: name.optional(), target: branch.nullable() }),
  z.strictObject({ worktreeId, target: branch.nullable() }),
]);

export function boardService(db: DatabaseSync, config: Settings, git: Git = reader()) {
  let state = readState(db, config.repositories);
  const changes = new EventEmitter();
  let failed = false;
  let editing = false;
  let running: Promise<void> | undefined;
  const queued = new Set<Repository>();

  function diagnostics(): Diagnostics {
    const { sequence, observedAt, partial } = state;
    return { sequence, observedAt, partial, scanning: !!running, failed };
  }

  function list(history: boolean): Board {
    const count = state.rows.filter(row => !row.archived).length;
    return { ...diagnostics(), projects: state.projects,
      rows: state.rows.filter(row => Boolean(row.archived) === history),
      totals: { current: count, history: state.rows.length - count } };
  }

  function findRow(id: string) {
    const row = state.rows.find(r => r.id === id);
    if (!row) throw new RequestError(404, "作業場所が見つかりません。");
    return row;
  }

  function detail(id: string): Detail {
    const row = findRow(id);
    return { sequence: state.sequence, row, events: timeline(db, row) };
  }

  function registered(id: RepositoryId) {
    const project = state.projects.find(p => p.id === id && p.monitoring);
    const repo = config.repositories.find(r => r.path === project?.path);
    if (!repo) throw new RequestError(404, "登録中のプロジェクトが見つかりません。");
    return repo;
  }

  async function drain() {
    while (queued.size) {
      const repos = Array.from(queued);
      queued.clear();
      await scan(db, repos, { git });
      state = readState(db, config.repositories);
      failed = false;
      changes.emit("change");
    }
  }

  function schedule(repositories: Repository[]) {
    for (const repo of repositories) queued.add(repo);
    if (!running && queued.size) {
      running = drain().catch(() => {
        queued.clear();
        failed = true;
        throw new RequestError(500, "再取得に失敗しました。保存済みの結果を表示しています。");
      }).finally(() => {
        running = undefined;
        changes.emit("change");
      });
      changes.emit("change");
    }
    return running;
  }

  async function rescan(input: unknown) {
    if (editing) throw new RequestError(409, "設定を保存中です。");
    const { repositoryId: id } = z.strictObject({ repositoryId: repositoryId.optional() }).parse(input);
    const repo = id ? registered(id) : undefined;
    const duplicate = state.projects.some(p => p.id === id && p.issues.includes("duplicate"));
    await schedule(repo && !duplicate ? [repo] : config.repositories);
  }

  async function newRepository(input: unknown) {
    const repo = parseConfig({ repositories: [registration.parse(input)] }, process.cwd())[0]!;
    let common: string;
    try {
      repo.path = canonical(repo.path);
      const gitDir = await read(git, repo.path, "rev-parse", "--path-format=absolute", "--git-common-dir");
      common = canonical(gitDir.trimEnd());
      const bare = (await read(git, repo.path, "rev-parse", "--is-bare-repository")).trim() === "true";
      const root = bare ? common : canonical((await read(git, repo.path, "rev-parse", "--show-toplevel")).trimEnd());
      if (root !== repo.path) throw new Error();
    } catch {
      throw new RequestError(400, "読み取れるローカル Git リポジトリのルートを指定してください。");
    }
    const known = db.prepare("SELECT id FROM repositories WHERE common_dir=?").get(common);
    if (config.repositories.some(r => r.path === repo.path) ||
      state.projects.some(project => project.monitoring && project.id === known?.id)) {
      throw new RequestError(409, "同じリポジトリがすでに登録されています。");
    }
    return repo;
  }

  async function configure(id: string | null, input: unknown) {
    if (running || editing) throw new RequestError(409, "更新中です。終了後にもう一度お試しください。");
    editing = true;
    try {
      const next = [...config.repositories];
      let changed: Repository | undefined;
      if (id === null) {
        changed = await newRepository(input);
        next.push(changed);
      } else {
        const repo = registered(repositoryId.parse(id));
        const index = next.indexOf(repo);
        const patch = update.parse(input);
        if ("monitoring" in patch) {
          next.splice(index, 1);
        } else {
          if (state.projects.some(p => p.id === id && p.issues.includes("duplicate"))) {
            throw new RequestError(409, "同一リポジトリの重複登録を先に解除してください。");
          }
          changed = structuredClone(repo);
          if ("worktreeId" in patch) {
            const row = findRow(patch.worktreeId);
            if (row.projectId !== id || row.archived) throw new RequestError(400, "対象の作業場所を確認してください。");
            if (patch.target) changed.worktreeParents[patch.worktreeId] = patch.target;
            else delete changed.worktreeParents[patch.worktreeId];
          } else {
            if (patch.name) changed.name = patch.name;
            if (patch.target) changed.target = patch.target;
            else delete changed.target;
          }
          next[index] = changed;
        }
      }
      config.save(next);
      state = readState(db, config.repositories);
      changes.emit("change");
      if (changed) await schedule([changed]);
    } finally {
      editing = false;
    }
  }

  // 登録終了後の再照合は保存済みの先端だけを使い、最後の観測を書き換えない。
  async function recheck(id: string): Promise<Recheck> {
    const row = findRow(id);
    const { head, target } = row.snapshot;
    if (row.archived !== "ended" || !head || !target) throw new RequestError(400, "再照合できる記録がありません。");
    const repo = registered(row.projectId);
    const observedAt = new Date().toISOString();
    let targetHead: string | null = null;
    try {
      const common = canonical((await read(git, repo.path, "rev-parse", "--path-format=absolute", "--git-common-dir")).trimEnd());
      const saved = db.prepare("SELECT common_dir FROM repositories WHERE id=?").get(row.projectId);
      if (common !== saved?.common_dir) return { target, targetHead, observedAt,
        integration: { state: "pending", reason: "different_repository" } };
      const ref = "refs/heads/" + target;
      const resolve = async () => parseRefs(await read(git, repo.path, "for-each-ref",
        "--format=%(objectname) %(refname)", ref)).get(ref) ?? null;
      targetHead = await resolve();
      if (!targetHead) return { target, targetHead, observedAt, integration: { state: "pending", reason: "missing_ref" } };
      const shallow = await read(git, repo.path, "rev-parse", "--is-shallow-repository");
      const result = await comparator(git, repo.path, shallow.trim() === "true", repo.mappings)(head, targetHead);
      return { target, targetHead, observedAt, integration: targetHead === await resolve() ? result :
        { state: "pending", reason: "unstable" } };
    } catch (error) {
      return { target, targetHead, observedAt, integration: { state: "pending", reason: issueOf(error) } };
    }
  }

  return { changes, diagnostics, list, detail, rescan, configure, recheck, idle: () => running };
}
export type BoardService = ReturnType<typeof boardService>;
