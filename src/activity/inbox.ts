import { readdirSync, statSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { activityEvent, type ActivityEvent, type RepositoryId, type Source } from "../contracts.ts";
import type { Project, Reception } from "../board/model.ts";
import { directory, failure, pendingId, readFile, writeCatalog, type Catalog } from "./files.ts";
import { applyEvents } from "./store.ts";

const incoming = activityEvent.required({ ordinal: true }).refine(e =>
  /^evt_(?:[a-f0-9]{64}|[a-f0-9-]{36})$/.test(e.eventId) && /^session_[a-f0-9]{64}$/.test(e.sessionKey) &&
  (!e.parentKey || /^session_[a-f0-9]{64}$/.test(e.parentKey)) &&
  (!e.turnRef || /^turn_[a-f0-9]{64}$/.test(e.turnRef)));

export function inbox(db: DatabaseSync, root?: string) {
  function last(product: Source): Reception["sources"][Source] {
    const row = db.prepare("SELECT observed_at,kind FROM events WHERE source=? ORDER BY observed_at DESC,seq DESC LIMIT 1")
      .get(product);
    return { lastAt: row ? String(row.observed_at) : null, lastKind: row ? row.kind as ActivityEvent["kind"] : null, error: null };
  }
  const status: Reception = {
    enabled: Boolean(root), pending: 0, invalid: 0, failure: null, sources: { claude: last("claude"), codex: last("codex") },
  };
  let catalog: Catalog | undefined;
  const waiting = new Map<string, { repo: RepositoryId; retry: number; checked: boolean }>();

  function sync(projects: Project[], scanned: RepositoryId[] = []) {
    if (!root) return;
    try {
      catalog = writeCatalog(db, projects, root);
      if (status.failure === "registry") status.failure = null;
      for (const pending of waiting.values()) {
        if (scanned.includes(pending.repo)) pending.checked = true;
      }
    } catch {
      catalog = undefined;
      status.failure = "registry";
    }
  }

  function collect(projects: Project[], now: number) {
    const discover = new Set<RepositoryId>();
    const changes = { changed: new Set<string>(), rescan: new Set<string>(), discover };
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
      status.pending = ready.length;
      const events: ActivityEvent[] = [];
      const remove: string[] = [];
      for (const { name } of ready) {
        if (remove.length === 256) break;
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
      for (const file of remove) {
        try {
          unlinkSync(file);
          status.pending--;
        } catch { unreadable = true; }
      }
      status.failure = unreadable ? "inbox" : null;
    } catch {
      status.failure = step;
      if (step === "inbox") catalog = undefined;
    }
    return changes;
  }

  return { status, sync, collect };
}
