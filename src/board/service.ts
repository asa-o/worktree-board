import { randomUUID } from "node:crypto";
import { EventEmitter } from "node:events";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { boardReport, repositoryId, taskId, worktreeId, type BoardReport, type RepositoryId, type WorktreeId } from "../contracts.ts";
import { inbox } from "../activity/inbox.ts";
import { catalogFor } from "../activity/files.ts";
import { liveHead } from "../progress/channel.ts";
import { applyReport, associate, association, resolveOccupiedReports, resolveSelfConflicts, taskAt } from "../progress/store.ts";
import { activityHistory, attachSessions, setQuestionHandled, silence } from "../activity/store.ts";
import { comparator } from "../git/compare.ts";
import { archiveDigest } from "../git/archive.ts";
import { graphVersions, readGraph } from "../git/graph.ts";
import { canonical, snapshot, targetChanged } from "../git/inspect.ts";
import { branch, inactivityDays, InspectionError, issueOf, parseConfig, retention, type Repository } from "../git/model.ts";
import { parseList, parseRefs } from "../git/parse.ts";
import { read, reader, type Git } from "../git/read.ts";
import { scan } from "../git/scan.ts";
import { lastActivity, type Board, type Detail, type Diagnostics, type Recheck, type Snapshot } from "./model.ts";
import { progressHistory, readState, registrations, timeline } from "./queries.ts";
import { localPath, RequestError, type Settings } from "./settings.ts";
import { day, erasure, expire, finishErasure } from "./maintenance.ts";
import { folderPicker } from "./folder.ts";
import { memoStore } from "./memos.ts";
import type { CleanupJob, CleanupPreview, CleanupResult } from "./cleanup.ts";
import { hasResidual } from "../git/residual.ts";
import { removalStore } from "./removal.ts";
import { historyActions } from "./history.ts";
import { prepareMove } from "./relocation.ts";

const name = z.string().trim().min(1).max(100);
export const registration = z.strictObject({
  path: z.string().trim().max(4096).refine(localPath), name: name.optional(), target: branch.optional(), localOnly: z.boolean().optional(),
});
export const update = z.union([
  z.strictObject({ monitoring: z.literal(false) }),
  z.strictObject({ localOnly: z.boolean() }),
  z.strictObject({ name: name.optional(), target: branch.nullable(), localOnly: z.boolean().optional(),
    path: registration.shape.path.optional() }),
  z.strictObject({ path: registration.shape.path }),
  z.strictObject({ worktreeId, target: branch.nullable() }),
]);

export function boardService(db: DatabaseSync, config: Settings, git: Git = reader(),
  options: { root?: string; trackMain?: boolean; now?: () => number; pickFolder?: (signal: AbortSignal) => Promise<string | null> } = {}) {
  const now = options.now ?? Date.now;
  resolveSelfConflicts(db);
  resolveOccupiedReports(db);
  let state = readState(db, config.repositories);
  let initial: typeof state.rows = [];
  const receiver = inbox(db, options.root);
  refreshActivity(now());
  let sequence = state.sequence + Number(db.prepare(`SELECT
    (SELECT count(*) FROM reports) + (SELECT coalesce(max(seq),0) FROM events) AS n`).get()!.n);
  const changes = new EventEmitter();
  let failed = false;
  let maintenanceFailed = false;
  let nextMaintenance = 0;
  try { finishErasure(db, options.root); }
  catch { maintenanceFailed = true; }
  let editing = false;
  let running: Promise<void> | undefined;
  const queued = new Map<Repository, Set<string> | undefined>();
  let timer: NodeJS.Timeout | undefined;
  const priority = new Map<string, number>();
  let lastActive = now(), lastList = now(), lastFull = now(), lastExpiry = now();
  let listing: Promise<void> | undefined;
  let reporting: Promise<void> | undefined;
  let cleaning: Promise<CleanupPreview | CleanupResult> | undefined;
  const jobs = new Map<string, CleanupJob>();
  const deleting = new Set<string>();
  const deferred = new Set<RepositoryId>();
  function deferredRepo(repo: Repository) {
    return deferred.size > 0 && state.projects.some(p => p.path === repo.path && deferred.has(p.id));
  }
  function checkPlace(id: string) {
    if (deleting.has(id) || (cleaning && !deleting.size)) throw new RequestError(409, "削除対象を確認中です。");
  }
  const removals = removalStore(db, git, now, () => {
    // 確認中に届いた開始通知も、削除の判断に使う。
    tick();
    return { ...diagnostics(), projects: state.projects, rows: state.rows };
  }, registered);

  function notify(ids?: string[]) {
    if (!ids || ids.length) sequence++;
    changes.emit("change", ids);
  }

  function refreshActivity(at: number) {
    const changed = new Set(attachSessions(db, state.rows, at));
    for (const row of state.rows) {
      const task = row.progress?.task;
      let since: string | undefined;
      if (!row.archived && task && !task.closedAt && row.snapshot.presence === "registered") {
        const latest = lastActivity(row)!;
        if (at - Date.parse(latest) >= config.inactivityDays * day) since = latest;
      }
      if (row.stalledSince === since) continue;
      if (since) row.stalledSince = since;
      else delete row.stalledSince;
      changed.add(row.id);
    }
    return changed;
  }

  function reload(scanned: RepositoryId[] = []) {
    state = readState(db, config.repositories);
    refreshActivity(now());
    receiver.sync(state.projects, scanned);
  }

  function diagnostics(): Diagnostics {
    const { observedAt, partial } = state;
    return { sequence, observedAt, partial, scanning: !!running, failed, reception: receiver.status,
      retention: config.retention, inactivityDays: config.inactivityDays, maintenanceFailed };
  }

  function list(history: boolean): Board {
    const rows = initial.length ? initial : state.rows;
    const count = rows.filter(row => !row.archived).length;
    return { ...diagnostics(), projects: state.projects,
      rows: rows.filter(row => Boolean(row.archived) === history),
      totals: { current: count, history: rows.length - count } };
  }

  // 初回取得中の仮の行を共有しない。SQLite の確定済みの観測だけを使う。
  function confirmed(): Board {
    const rows = state.rows.filter(row => !row.archived);
    return { ...diagnostics(), projects: state.projects, rows, totals: { current: rows.length, history: state.rows.length - rows.length } };
  }

  function findRow(id: string) {
    const row = state.rows.find(r => r.id === id);
    if (!row) throw new RequestError(404, "作業場所が見つかりません。");
    return row;
  }

  function detail(id: string): Detail {
    const row = findRow(id);
    const task = row.progress?.task;
    const place = row.archived === "task" ? state.rows.find(r => r.id === row.snapshot.worktreeId && !r.archived)
      : !row.archived && !task ? row : undefined;
    const resumeHead = row.archived === "task" && place && task && place.snapshot.presence === "registered" &&
      (!place.progress?.task || place.progress.task.taskId === task.taskId) &&
      taskAt(db, task.taskId)?.revision === task.revision ? place.snapshot.head : null;
    const project = place && state.projects.find(p => p.id === place.projectId);
    const actions = place && project ? historyActions(db, place, project) : null;
    const archived = actions?.undoBlocked === null && (!row.archived || actions.id === id)
      ? state.rows.find(r => r.id === actions.id)?.progress?.task : null;
    const undoArchive = archived && actions ? { key: actions.key, taskId: archived.taskId,
      revision: archived.revision, title: archived.title } : null;
    return { sequence, row, resumeHead, ...(hasResidual(row) && { residual: true }), historyActions: actions?.id === id ? actions : null,
      undoArchive, events: timeline(db, row), activity: activityHistory(db, id), ...progressHistory(db, row) };
  }

  function changeQuestion(place: string, input: unknown) {
    checkPlace(place);
    const { questionId, handled } = z.strictObject({
      questionId: z.string().regex(/^[0-9a-f]{64}$/), handled: z.boolean(),
    }).parse(input);
    if (findRow(place).archived || !setQuestionHandled(db, place, questionId, handled)) {
      throw new RequestError(409, "依頼の状態が変わりました。最新の「担当と稼働」を確認してください。");
    }
    const changed = refreshActivity(now());
    if (changed.size) notify([...changed]);
  }

  function changeArchive(id: string, input: unknown) {
    const { action } = z.strictObject({ action: z.enum(["archive", "restore"]) }).parse(input);
    const row = findRow(id);
    if (row.archiveAction !== action || editing || deferred.has(row.projectId)) {
      throw new RequestError(409, "作業場所の状態が変わりました。一覧で確認してください。");
    }
    const place = row.snapshot.worktreeId;
    const observation = place ? null : Number(id.slice("ob_".length));
    if (action === "archive") {
      db.prepare("INSERT INTO place_archives(worktree_id,observation_id,archived_at) VALUES(?,?,?)")
        .run(place, observation, new Date(now()).toISOString());
    } else {
      db.prepare("DELETE FROM place_archives WHERE worktree_id=? OR observation_id=?").run(place, observation);
    }
    state = readState(db, config.repositories);
    refreshActivity(now());
    notify();
  }

  function progressChanged(place: string) {
    const before = state;
    state = readState(db, config.repositories);
    refreshActivity(now());
    receiver.refreshReports();
    const old = new Map(before.rows.map(r => [r.id, r]));
    if (old.size !== state.rows.length || state.rows.some(r => !old.has(r.id))) return notify();
    const task = findRow(place).progress?.task?.taskId;
    notify(state.rows.filter(r => r.id === place || (task && r.progress?.task?.taskId === task) ||
      JSON.stringify(r) !== JSON.stringify(old.get(r.id))).map(r => r.id));
  }

  async function verifyHead(place: WorktreeId, observed?: string, closing?: Pick<BoardReport, "stage" | "taskId">) {
    const row = state.rows.find(r => r.id === place);
    if (!row || row.archived) return null;
    // 終了時は作業先の HEAD が同じでも、比較先と関連場所を含めて観測を確定する。
    const freeze = closing?.stage === "done" || closing?.stage === "cancelled";
    if (freeze || (observed && row.snapshot.head !== observed)) {
      const paths = new Set([row.snapshot.path]);
      if (freeze && closing.taskId) for (const related of state.rows) {
        if (!related.archived && related.progress?.task?.taskId === closing.taskId) paths.add(related.snapshot.path);
      }
      if (deferred.has(row.projectId)) throw new RequestError(409, "このプロジェクトの削除処理が終わってから再確認してください。");
      await schedule([registered(row.projectId)], paths);
    }
    const latest = findRow(place);
    if (latest.archived || latest.snapshot.presence !== "registered") return null;
    const head = await liveHead(catalogFor(db, state.projects), place, git);
    return findRow(place).archived ? null : head;
  }

  async function correct(id: string, input: unknown) {
    const report = boardReport.parse(input);
    checkPlace(report.worktreeId);
    if (report.taskId !== taskId.parse(id) || report.turnRef || report.defer) throw new RequestError(400, "訂正の対象を確認してください。");
    const head = await verifyHead(report.worktreeId, report.head, report);
    checkPlace(report.worktreeId);
    if (!head) throw new RequestError(409, "現在の先端を確認できません。再取得してください。");
    const result = applyReport(db, "user", report, new Date(now()).toISOString(), head);
    if (result.status === "invalid") throw new RequestError(400, "作業と場所を確認してください。");
    progressChanged(report.worktreeId);
    if (result.status === "conflict") throw new RequestError(409, "版が変わりました。両方の報告を確認して選んでください。");
    if (result.status === "outdated") throw new RequestError(409, "先端が変わったため履歴にのみ保存しました。再取得してください。");
    if (result.status === "pending") throw new RequestError(409, "関連付けを保留しました。詳細を確認してください。");
    return result;
  }

  async function changeLink(id: string, input: unknown, expected?: { head: string | null; registration: number | null }) {
    const command = association.parse(input);
    const place = command.worktreeId;
    checkPlace(place);
    const row = findRow(place);
    if (row.archived) throw new RequestError(409, "登録中の場所を指定してください。");
    const task = id === "new" ? null : taskId.parse(id);
    if (command.action === "archive" || command.action === "undoArchive") {
      // 表示後の未コミット変更、同じパスでの作り直しも先に再走査する。
      if (deferred.has(row.projectId)) throw new RequestError(409, "このプロジェクトの削除処理が終わってから保管してください。");
      await schedule([registered(row.projectId)], new Set([row.snapshot.path]));
      const current = findRow(place);
      const s = current.snapshot;
      const project = state.projects.find(p => p.id === current.projectId && p.monitoring);
      if ((expected && (expected.head !== s.head || expected.registration !== s.generation)) ||
          !project || current.archived || s.presence !== "registered" || !s.head || s.path !== row.snapshot.path) {
        throw new RequestError(409, "登録中のワークツリーを確認できません。再取得してください。");
      }
      const digest = await archiveDigest(git, s.path, s.changes).catch(() => null);
      if (command.action === "undoArchive") {
        const actions = historyActions(db, current, project, digest);
        if (actions?.key !== command.historyKey || actions.undoBlocked !== null) {
          throw new RequestError(409, actions?.undoBlocked ?? "保管した作業が変わりました。履歴を確認してください。");
        }
      }
      const head = await verifyHead(place);
      checkPlace(place);
      if (findRow(place) !== current || !head || head !== s.head ||
          !associate(db, task, command, new Date(now()).toISOString(), head, { digest })) {
        throw new RequestError(409, "作業またはワークツリーの状態が変わりました。再取得してください。");
      }
      progressChanged(place);
      return;
    }
    const candidate = "requestId" in command && command.action !== "keep"
      ? detail(place).reports.find(r => r.requestId === command.requestId) : undefined;
    const head = command.action === "keep" ? null :
      await verifyHead(place, candidate?.head, candidate && { stage: candidate.stage,
        taskId: command.action === "attach" ? command.primary?.taskId : candidate.taskId ?? undefined });
    checkPlace(place);
    if (!associate(db, task, command, new Date(now()).toISOString(), head)) {
      throw new RequestError(409, "作業ID、現在の版と先端を確認して選び直してください。");
    }
    progressChanged(place);
  }

  function registered(id: RepositoryId) {
    const project = state.projects.find(p => p.id === id && p.monitoring);
    const repo = config.repositories.find(r => r.path === project?.path);
    if (!repo) throw new RequestError(404, "登録中のプロジェクトが見つかりません。");
    return repo;
  }

  async function historyVersions(id: string) {
    const key = repositoryId.parse(id);
    const repo = registered(key);
    const common = db.prepare("SELECT common_dir FROM repositories WHERE id=?").get(key)?.common_dir;
    if (typeof common !== "string" || running || (cleaning && !deleting.size) || deferred.has(key)) throw new RequestError(409, "走査中です。");
    const rows = confirmed().rows.filter(r => r.projectId === id && r.snapshot.presence === "registered" && !r.snapshot.bare);
    const result = await graphVersions(git, repo.path, common, rows.map(r => r.snapshot));
    if (repo !== registered(key)) throw new RequestError(409, "登録設定が変わりました。");
    return result;
  }

  async function commits(id: string, offset = 0) {
    return commitPage(repositoryId.parse(id), offset);
  }

  async function worktreeCommits(id: string, offset = 0) {
    const { projectId, archived, snapshot } = findRow(id);
    if (archived || snapshot.presence !== "registered" || !snapshot.worktreeId || snapshot.bare) {
      throw new RequestError(409, "登録中のワークツリーを選んでください。");
    }
    return commitPage(projectId, offset, snapshot);
  }

  async function commitPage(key: RepositoryId, offset: number, worktree?: Snapshot) {
    const repo = registered(key);
    const common = db.prepare("SELECT common_dir FROM repositories WHERE id=?").get(key)?.common_dir;
    if (typeof common !== "string") throw new RequestError(409, "Git の走査が完了してから再取得してください。");
    try {
      const page = await readGraph(git, repo.path, common, offset, worktree);
      if (repo !== registered(key)) throw new RequestError(409, "登録設定が変わりました。再取得してください。");
      return page;
    } catch (error) {
      if (error instanceof RequestError) throw error;
      if (error instanceof InspectionError && error.issue === "unstable") {
        if (worktree) throw new RequestError(409, "Git の状態が変わりました。ワークツリー一覧の「再取得」で更新してください。");
        throw new RequestError(409, "取得中に Git の履歴が変わりました。再取得してください。");
      }
      throw new RequestError(503, "Git の履歴を取得できません。登録先とリポジトリの状態を確認してください。");
    }
  }

  async function drain(removed?: ReadonlySet<string>) {
    while (queued.size) {
      const repos = Array.from(queued.keys());
      const focus = new Map<Repository, Set<string>>();
      for (const [repo, paths] of queued) if (paths) focus.set(repo, paths);
      queued.clear();
      if (!state.rows.length && !state.sequence) {
        initial = await registrations(git, state.projects.filter(p => repos.some(r => r.path === p.path)), now);
        if (initial.length) notify();
      }
      const previous = new Map<Repository, Map<string, Snapshot>>();
      for (const repo of focus.keys()) {
        const project = state.projects.find(p => p.monitoring && p.path === repo.path);
        previous.set(repo, new Map(state.rows.filter(r => r.projectId === project?.id && !r.archived)
          .map(r => [r.snapshot.path, r.snapshot])));
      }
      const result = await scan(db, repos, { git, focus, previous, trackMain: !!options.trackMain,
        now: () => new Date(now()), ...(removed && { removed }) });
      initial = [];
      const before = state;
      reload(result.repositories.flatMap((r, i) => r.repositoryId && !r.issues.length && !focus.has(repos[i]!) ?
        [r.repositoryId] : []));
      failed = false;
      const ids = result.repositories.flatMap(r => r.worktrees.map(w => w.worktreeId));
      const sameList = focus.size === repos.length && state.rows.length === before.rows.length &&
        state.rows.every((row, i) => row.id === before.rows[i]?.id && row.archived === before.rows[i]?.archived) &&
        state.projects.every((p, i) => {
          const old = before.projects[i];
          return old?.id === p.id && JSON.stringify(p.candidates) === JSON.stringify(old.candidates) &&
            JSON.stringify(p.issues) === JSON.stringify(old.issues);
        });
      notify(sameList && ids.every(id => id !== null) ? ids : undefined);
    }
  }

  function schedule(repositories: Repository[], paths?: Set<string>, removed?: ReadonlySet<string>) {
    for (const repo of repositories) {
      // 削除途中の不完全な状態は記録せず、対象プロジェクトは最後にまとめて走査する。
      if (!removed && deferredRepo(repo)) continue;
      if (!queued.has(repo) || !paths) queued.set(repo, paths && new Set(paths));
      else for (const path of paths) queued.get(repo)?.add(path);
    }
    if (!running && queued.size) {
      running = drain(removed).catch(() => {
        queued.clear();
        failed = true;
        if (initial.length) {
          initial = [];
          notify();
        }
        throw new RequestError(500, "再取得に失敗しました。保存済みの結果を表示しています。");
      }).finally(() => {
        running = undefined;
        notify([]);
      });
      notify([]);
    }
    return running;
  }

  function background(repos: Repository[], paths?: Set<string>) {
    void schedule(repos, paths)?.catch(() => { /* 失敗は診断に反映済み。 */ });
  }

  function cleanup(action: "preview", input: unknown, signal?: AbortSignal): Promise<CleanupPreview>;
  function cleanup(action: "remove", input: unknown): Promise<CleanupResult>;
  function cleanup(action: "start", input: unknown): Promise<CleanupJob>;
  async function cleanup(action: "preview" | "remove" | "start", input: unknown, signal?: AbortSignal) {
    if (editing || cleaning || reporting) throw new RequestError(409, "別の操作中です。終了後にもう一度お試しください。");
    const plan = action === "preview" ? null : removals.prepare(input);
    if (plan) for (const { item } of plan.targets) {
      deleting.add(item.id);
      const project = state.rows.find(row => row.id === item.id)?.projectId;
      if (project) deferred.add(project);
    }
    editing = !plan;
    const job: CleanupJob = { id: randomUUID(), phase: "waiting", completed: 0, total: deleting.size };
    const work = Promise.resolve(running).then(async () => {
      if (!plan) return removals.preview(input, signal);
      const result = await removals.execute(plan, job, async (repos, removed) => {
        // 別プロジェクトの再取得と重なっても、登録終了を即時反映する印を失わない。
        await running?.catch(() => {});
        await schedule(repos, undefined, removed);
        if (Array.from(removed).some(id => findRow(id).archived !== "ended")) throw new Error();
      });
      job.phase = "done";
      job.result = result;
      return result;
    }).finally(() => {
      deleting.clear();
      deferred.clear();
      cleaning = undefined;
      editing = false;
    });
    cleaning = work;
    if (action !== "start") return work;
    // 完了を待つと Windows の直列通信で一覧やメモの操作まで待たせてしまう。
    void work.catch(() => { job.phase = "failed"; });
    if (jobs.size >= 16) jobs.delete(jobs.keys().next().value!);
    jobs.set(job.id, job);
    return { ...job };
  }

  function cleanupStatus(input: unknown) {
    const { id } = z.strictObject({ id: z.uuid() }).parse(input);
    const job = jobs.get(id);
    if (!job) throw new RequestError(404, "削除処理が見つかりません。一覧を再取得してください。");
    return { ...job };
  }

  async function checkRegistrations() {
    for (const repo of config.repositories) {
      if (deferredRepo(repo)) continue;
      const project = state.projects.find(p => p.monitoring && p.path === repo.path);
      const rows = state.rows.filter(row => row.projectId === project?.id && (!row.archived || row.archiveAction === "restore"));
      let changed = true;
      try {
        const refs = await snapshot(git, repo.path, options.trackMain ? repo : undefined);
        const list = parseList(refs.list);
        changed = !!project?.issues.length || list.length !== rows.length || rows.some(({ snapshot: s, archived }) => {
          const entry = list.find(item => item.path === s.path);
          // 保管中もフォルダの復帰と登録の消失を検知する。残った登録だけで毎回全件走査しない。
          if (archived) return !entry?.prunable || (!s.worktreeId && (entry.branch !== s.branch || entry.head !== s.head));
          return !entry || s.presence !== "registered" || targetChanged(s, refs.refs, refs.tracking) || entry.head !== s.head ||
            entry.branch !== s.branch || entry.locked !== s.locked || entry.prunable !== s.prunable;
        });
      } catch { /* 通常の走査で取得失敗を記録する。 */ }
      if (changed && !editing && config.repositories.includes(repo)) background([repo]);
    }
  }

  function maintain(at: number) {
    const retry = maintenanceFailed;
    try {
      finishErasure(db, options.root);
      const removed = expire(db, options.root, config.retention, at);
      if (removed) {
        receiver.refreshReports();
        refreshActivity(at);
      }
      nextMaintenance = at + day;
      maintenanceFailed = false;
      if (removed || retry) notify();
    } catch {
      maintenanceFailed = true;
      nextMaintenance = at + 60_000;
      notify([]);
    }
  }

  function setInactivity(input: unknown) {
    if (cleaning) throw new RequestError(409, "削除処理の終了後に設定を保存してください。");
    if (editing) throw new RequestError(409, "設定を保存中です。");
    const value = z.strictObject({ days: inactivityDays }).parse(input);
    config.save(config.repositories, undefined, value.days);
    refreshActivity(now());
    notify();
  }

  function keep(input: unknown) {
    if (cleaning) throw new RequestError(409, "削除処理の終了後に設定を保存してください。");
    if (editing) throw new RequestError(409, "設定を保存中です。");
    const days = retention.parse(input);
    config.save(config.repositories, days);
    nextMaintenance = 0;
    notify([]);
  }

  function removal(id: string, input?: unknown) {
    const key = repositoryId.parse(id);
    const project = state.projects.find(p => p.id === key);
    if (!project) throw new RequestError(404, "プロジェクトが見つかりません。");
    if (running || reporting || editing || cleaning || listing) throw new RequestError(409, "更新中です。終了後にもう一度お試しください。");
    finishErasure(db, options.root);
    const plan = erasure(db, options.root, project);
    if (input === undefined) return plan.preview;
    const { confirmation } = z.strictObject({ confirmation: z.string() }).parse(input);
    plan.erase(confirmation);
    reload();
    receiver.refreshReports();
    try { finishErasure(db, options.root); }
    catch {
      maintenanceFailed = true;
      nextMaintenance = now() + 60_000;
      notify();
      throw new RequestError(500, "DB の削除は完了しました。受信ファイルの整理は自動で再試行します。");
    }
    notify();
  }

  // ファイル監視の取りこぼし、起動前の通知、保存先が一時的に利用できない場合も再読込で回復する。
  function tick() {
    try { poll(); }
    catch {
      receiver.status.failure = "database";
      notify([]);
    }
  }

  function poll() {
    const at = now();
    if (at >= nextMaintenance && !reporting) maintain(at);
    const status = JSON.stringify(receiver.status);
    const { changed, rescan, discover, reports } = receiver.collect(state.projects, at, deferred);
    if (reports.length && !reporting && (!cleaning || deleting.size)) {
      reporting = receiver.collectReports(reports, at, verifyHead, id => {
        progressChanged(id);
        if (!priority.has(id)) priority.set(id, now() + 500);
      }).finally(() => { reporting = undefined; notify([]); });
    }
    if (changed.size || at - lastExpiry >= 1000) {
      lastExpiry = at;
      for (const id of refreshActivity(at)) changed.add(id);
    }
    if (changed.size || status !== JSON.stringify(receiver.status)) notify([...changed]);
    for (const id of rescan) if (!priority.has(id)) priority.set(id, at + 500);
    if (!cleaning || deleting.size) for (const id of discover) background([registered(id)]);
    if (editing) return;
    if (at - lastFull >= 300_000) {
      lastFull = lastList = lastActive = at;
      priority.clear();
      background(config.repositories);
      return;
    }
    if (at - lastList >= 30_000 && !listing && !running) {
      lastList = at;
      listing = checkRegistrations().finally(() => { listing = undefined; });
    }
    if (at - lastActive >= 15_000) {
      lastActive = at;
      for (const row of state.rows) {
        if (row.sessions.some(s => (s.state === "running" || s.state === "permission") &&
            at - Date.parse(s.at) < silence)) priority.set(row.id, at);
      }
    }
    const targets = new Map<Repository, Set<string>>();
    for (const [id, due] of priority) {
      if (due > at) continue;
      priority.delete(id);
      const row = state.rows.find(r => r.id === id && !r.archived);
      if (!row) continue;
      const repo = registered(row.projectId);
      const paths = targets.get(repo) ?? new Set<string>();
      paths.add(row.snapshot.path);
      targets.set(repo, paths);
    }
    for (const [repo, paths] of targets) background([repo], paths);
  }

  function watch() {
    if (timer) return;
    receiver.sync(state.projects);
    tick();
    timer = setInterval(tick, 250);
    timer.unref();
  }

  async function close() {
    clearInterval(timer);
    timer = undefined;
    await listing;
    await reporting;
    await cleaning?.catch(() => {});
    await running?.catch(() => {});
  }

  async function rescan(input: unknown) {
    if (editing) throw new RequestError(409, "設定を保存中です。");
    const { repositoryId: id } = z.strictObject({ repositoryId: repositoryId.optional() }).parse(input);
    const repo = id ? registered(id) : undefined;
    const duplicate = state.projects.some(p => p.id === id && p.issues.includes("duplicate"));
    await schedule(repo && !duplicate ? [repo] : config.repositories);
  }

  async function repositoryRoot(path: string, current?: RepositoryId) {
    let common: string;
    try {
      path = canonical(path);
      const gitDir = await read(git, path, "rev-parse", "--path-format=absolute", "--git-common-dir");
      common = canonical(gitDir.trimEnd());
      const bare = (await read(git, path, "rev-parse", "--is-bare-repository")).trim() === "true";
      const root = bare ? common : canonical((await read(git, path, "rev-parse", "--show-toplevel")).trimEnd());
      if (root !== path || !localPath(path) || !localPath(common)) throw new Error();
    } catch {
      throw new RequestError(400, "読み取れるローカル Git リポジトリのルートを指定してください。");
    }
    const known = db.prepare("SELECT id FROM repositories WHERE common_dir=?").get(common);
    if (state.projects.some(p => p.monitoring && p.id !== current && (p.path === path || p.id === known?.id))) {
      throw new RequestError(409, "同じリポジトリがすでに登録されています。");
    }
    return { path, common };
  }

  async function configure(id: string | null, input: unknown, waitForScan = true) {
    if (running || editing || cleaning || reporting) throw new RequestError(409, "更新中です。終了後にもう一度お試しください。");
    editing = true;
    try {
      const next = [...config.repositories];
      let changed: Repository | undefined;
      let move: (() => void) | undefined;
      if (id === null) {
        changed = parseConfig({ repositories: [registration.parse(input)] }, process.cwd())[0]!;
        changed.path = (await repositoryRoot(changed.path)).path;
        next.push(changed);
      } else {
        const key = repositoryId.parse(id);
        const repo = registered(key);
        const index = next.indexOf(repo);
        const patch = update.parse(input);
        if ("monitoring" in patch) {
          next.splice(index, 1);
        } else {
          if (state.projects.some(p => p.id === id && p.issues.includes("duplicate"))) {
            throw new RequestError(409, "同一リポジトリの重複登録を先に解除してください。");
          }
          changed = structuredClone(repo);
          if ("path" in patch && patch.path && patch.path !== repo.path) {
            const root = await repositoryRoot(patch.path, key);
            changed.path = root.path;
            move = await prepareMove(db, git, key, root);
          }
          if ("localOnly" in patch && !("target" in patch)) changed.localOnly = patch.localOnly;
          else if ("worktreeId" in patch) {
            const row = findRow(patch.worktreeId);
            if (row.projectId !== id || row.archived) throw new RequestError(400, "対象の作業場所を確認してください。");
            if (patch.target) changed.worktreeParents[patch.worktreeId] = patch.target;
            else delete changed.worktreeParents[patch.worktreeId];
          } else if ("target" in patch) {
            if (patch.localOnly !== undefined) changed.localOnly = patch.localOnly;
            if (patch.name) changed.name = patch.name;
            if (patch.target) changed.target = patch.target;
            else delete changed.target;
          }
          next[index] = changed;
        }
      }
      if (move) {
        if (running || reporting) throw new RequestError(409, "更新中です。終了後にもう一度お試しください。");
        const previous = config.repositories;
        db.exec("BEGIN IMMEDIATE");
        try {
          move();
          config.save(next);
          db.exec("COMMIT");
        } catch (error) {
          if (db.isTransaction) db.exec("ROLLBACK");
          if (config.repositories === next) config.save(previous);
          throw error;
        }
      } else config.save(next);
      reload();
      notify();
      // 常駐版は設定の保存を先に応答し、走査結果を変更通知で返す。
      if (changed && waitForScan) await schedule([changed]);
      else if (changed) background([changed]);
    } finally {
      editing = false;
    }
  }

  // 履歴の再照合は保存済みの先端だけを使い、最後の観測を書き換えない。
  async function recheck(id: string): Promise<Recheck> {
    const row = findRow(id);
    const { head, target } = row.snapshot;
    if (!(row.archived === "ended" || row.archived === "manual") || !head || !target) {
      throw new RequestError(400, "再照合できる記録がありません。");
    }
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

  return { changes, diagnostics, list, confirmed, detail, rescan, configure, recheck, commits, worktreeCommits, historyVersions, correct, changeLink,
    changeQuestion, changeArchive, cleanup, cleanupStatus, memos: memoStore(db, now),
    pickFolder: folderPicker(options.pickFolder), watch, tick, close, keep, setInactivity, removal,
    idle: async () => { await reporting; await cleaning; await running; } };
}
export type BoardService = ReturnType<typeof boardService>;
