import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { activityEvent, type ActivityEvent, type BoardReport, type RepositoryId, type Source, type WorktreeId } from "../contracts.ts";
import type { Project, Reception } from "../board/model.ts";
import { directory, failure, pendingId, readFile, writeCatalog, type Catalog } from "./files.ts";
import { applyEvents } from "./store.ts";
import { applyReport, applyTarget, destination, envelope, receipt, type Envelope } from "../progress/store.ts";

const incoming = activityEvent.required({ ordinal: true }).refine(e =>
  (e.kind !== "turn.question" || (e.source === "claude" && !e.parentKey && !!e.turnRef)) &&
  (!(e.kind === "turn.action" || e.kind.startsWith("question.")) || (e.source === "codex" && !e.parentKey && !!e.turnRef)) &&
  /^evt_(?:[a-f0-9]{64}|[a-f0-9-]{36})$/.test(e.eventId) && /^session_[a-f0-9]{64}$/.test(e.sessionKey) &&
  (!e.parentKey || /^session_[a-f0-9]{64}$/.test(e.parentKey)) &&
  (!e.turnRef || /^turn_[a-f0-9]{64}$/.test(e.turnRef)));

export function inbox(db: DatabaseSync, root?: string) {
  function last(product: Source): Reception["sources"][Source] {
    const row = db.prepare("SELECT observed_at,kind FROM events WHERE source=? ORDER BY observed_at DESC,seq DESC LIMIT 1")
      .get(product);
    const reports = db.prepare(`SELECT max(reported_at) AS last, count(*) FILTER
      (WHERE status IN ('pending','conflict') AND decision IS NULL) AS pending
      FROM reports WHERE source=?`).get(product)!;
    const missing = db.prepare(`SELECT count(*) n FROM events e WHERE source=? AND kind IN ('turn.stopped','turn.question','turn.action')
      AND held IS NULL AND parent_key IS NULL AND turn_ref IS NOT NULL AND NOT EXISTS
        (SELECT 1 FROM reports r WHERE r.source=e.source AND r.session_key=e.session_key AND r.turn_ref=e.turn_ref)`)
      .get(product)!;
    return { lastAt: row ? String(row.observed_at) : null, lastKind: row ? row.kind as ActivityEvent["kind"] : null,
      lastReportAt: reports.last as string | null, missingReports: Number(missing.n), pendingReports: Number(reports.pending), error: null };
  }
  const status: Reception = {
    enabled: Boolean(root), pending: 0, overdue: false, invalid: 0, failure: null, sources: { claude: last("claude"), codex: last("codex") },
  };
  let catalog: Catalog | undefined;
  const waiting = new Map<string, { repo: RepositoryId; retry: number; checked: boolean }>();
  const limit = 256;
  // ファイル名は乱数。滞留時は分割前に全体の順序を決め、次回には並べ替えのキーだけを残す。
  let backlog = new Map<string, string>();
  function orderBatch(folder: string, ready: { name: string }[]) {
    if (ready.length <= limit) {
      backlog.clear();
      return;
    }
    const order = new Map<string, string>();
    for (const { name } of ready) {
      if (name.endsWith(".report.ready")) continue;
      let key = backlog.get(name);
      if (!key) {
        try {
          const e = incoming.parse(readFile(join(folder, name), 4096));
          key = e.observedAt + String(e.ordinal).padStart(16, "0");
        } catch { continue; } // 本処理で再検証し、読取失敗と形式不正を区別する。
      }
      order.set(name, key);
    }
    ready.sort((a, b) => (order.get(a.name) ?? "").localeCompare(order.get(b.name) ?? ""));
    backlog = order;
  }

  function sync(projects: Project[], scanned: RepositoryId[] = []) {
    if (!root) return;
    try {
      catalog = writeCatalog(db, projects, root);
      if (status.failure === "registry") status.failure = null;
      for (const [name, pending] of waiting) {
        if (!catalog.repos.some(r => r.id === pending.repo)) waiting.delete(name);
        if (scanned.includes(pending.repo)) pending.checked = true;
      }
    } catch {
      catalog = undefined;
      status.failure = "registry";
    }
  }

  function collect(projects: Project[], now: number, deferredReports?: ReadonlySet<RepositoryId>) {
    const discover = new Set<RepositoryId>();
    const changes = { changed: new Set<string>(), rescan: new Set<string>(), discover, reports: [] as string[] };
    if (!root) return changes;
    if (!catalog) sync(projects);
    if (!catalog) return changes;
    let step: Reception["failure"] = "inbox";
    try {
      const diagnostics = directory(join(directory(root), "diagnostics"));
      let unreadable = false;
      for (const product of ["claude", "codex"] as const) {
        const file = join(diagnostics, product + ".json");
        try {
          status.sources[product].error = statSync(file, { throwIfNoEntry: false }) ?
            failure.parse(readFile(file, 1024)) : null;
        } catch { unreadable = true; }
      }
      const folder = directory(join(root, "inbox"));
      const ready = readdirSync(folder, { withFileTypes: true })
        .filter(entry => entry.isFile() && entry.name.endsWith(".ready"));
      orderBatch(folder, ready);
      status.pending = ready.length;
      status.overdue = ready.some(entry => (statSync(join(folder, entry.name), { throwIfNoEntry: false })?.mtimeMs ?? now) < now - 86_400_000);
      const stopped = new Set(projects.filter(p => !p.monitoring).map(p => p.id));
      const owner = stopped.size || deferredReports?.size ? db.prepare("SELECT repo_id FROM worktrees WHERE id=?") : undefined;
      const events: ActivityEvent[] = [];
      const remove: string[] = [];
      for (const { name } of ready) {
        if (name.endsWith(".report.ready")) {
          const file = join(folder, name);
          if (owner) {
            try {
              const id = destination(envelope.parse(readFile(file, 16384)));
              const repo = owner.get(id)?.repo_id as RepositoryId;
              // 削除中も稼働通知は取り込み、対象プロジェクトの報告だけ再走査まで残す。
              if (stopped.has(repo) || deferredReports?.has(repo)) continue;
            } catch { /* 検証と診断は報告処理で行う。 */ }
          }
          changes.reports.push(file);
          continue;
        }
        if (remove.length === limit) break;
        const file = join(folder, name);
        let event: ActivityEvent;
        try {
          event = incoming.parse(readFile(file, 4096));
          if (Date.parse(event.observedAt) > now + 60_000) throw new Error();
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code) {
            // 一時的に読めないファイルは残し、他の通知の処理を続ける。
            unreadable = true;
            continue;
          }
          status.invalid++;
          remove.push(file);
          continue;
        }
        const repoId = event.pendingRepository;
        if (owner && stopped.has(repoId ?? (owner.get(event.worktreeId)?.repo_id as RepositoryId))) continue;
        const repo = catalog.repos.find(r => repoId ? r.id === repoId : r.trees.some(tree => tree.id === event.worktreeId));
        if (repoId && repo && event.worktreeId.startsWith("wt_pending_")) {
          const salt = catalog.salt;
          const tree = repo.trees.find(t => pendingId(salt, t.admin, t.identity) === event.worktreeId);
          if (tree) {
            event.worktreeId = tree.id;
            delete event.pendingRepository;
          } else if (!waiting.get(name)?.checked) {
            if (now >= (waiting.get(name)?.retry ?? 0)) {
              discover.add(repoId);
              waiting.set(name, { repo: repoId, checked: false, retry: now + 30_000 });
            }
            continue;
          }
        }
        waiting.delete(name);
        if (repo && !event.pendingRepository) events.push(event);
        else status.invalid++;
        remove.push(file);
      }
      if (events.length) {
        step = "database";
        Object.assign(changes, applyEvents(db, events, new Date(now).toISOString()));
        for (const product of new Set(events.map(e => e.source))) {
          const error = status.sources[product].error;
          status.sources[product] = { ...last(product), error };
        }
        step = "inbox";
      }
      // 同じバッチの開始通知を先に確定する。残りの通知は次の巡回で取り込む。
      if (remove.length === limit) changes.reports.length = 0;
      for (const file of remove) {
        try {
          unlinkSync(file);
          status.pending--;
        } catch { unreadable = true; }
      }
      status.failure = unreadable ? "inbox" : null;
    } catch {
      changes.reports.length = 0;
      status.failure = step;
      if (step === "inbox") catalog = undefined;
    }
    return changes;
  }

  function refreshReports() {
    for (const product of ["claude", "codex"] as const) {
      status.sources[product] = { ...last(product), error: status.sources[product].error };
    }
  }
  async function collectReports(files: string[], now: number,
    verify: (id: WorktreeId, observed: string, report?: BoardReport) => Promise<string | null>, updated: (id: string) => void) {
    if (!catalog) return;
    const batch: { file: string; message: Envelope }[] = [];
    for (const file of files) {
      try {
        const message = envelope.parse(readFile(file, 16384));
        if (Date.parse(message.at) > now + 60_000) throw new Error();
        batch.push({ file, message });
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code) { status.failure = "inbox"; continue; }
        status.invalid++;
        try { unlinkSync(file); status.pending--; } catch { status.failure = "inbox"; }
      }
    }
    batch.sort((a, b) => a.message.at.localeCompare(b.message.at));
    for (const { file, message } of batch.slice(0, 64)) {
      const { at, source, observedHead } = message;
      try {
        if ("target" in message || !receipt(db, source, message.report)) {
          const id = destination(message);
          const head = await verify(id, observedHead, "report" in message ? message.report : undefined);
          if (!catalog) return;
          const registered = catalog.repos.some(r => r.trees.some(t => t.id === id));
          if ("target" in message) {
            // 編集中に先端が進んでも、同じ世代の作業場所なら稼働は追従する。
            if (registered && head && applyTarget(db, source, message.target, at)) updated(id);
          } else {
            const { report } = message;
            const result = applyReport(db, source, report, at, registered && head ?
              (observedHead === report.head ? head : observedHead) : null);
            if (result.status === "invalid") status.invalid++;
            else updated(id);
          }
        }
      } catch {
        status.failure = "database";
        return;
      }
      try { unlinkSync(file); status.pending--; } catch { status.failure = "inbox"; }
    }
  }

  return { status, sync, collect, refreshReports, collectReports };
}
