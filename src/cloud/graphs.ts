import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { BoardService } from "../board/service.ts";
import type { CommitPage } from "../git/graph.ts";
import { endpoint } from "../cloud-contract/environment.ts";
import { graphCommit, job, pageLimit, permitted, submission, type GraphCommit, type GraphPage, type Job,
  type Submission } from "../cloud-contract/graph.ts";
import type { Permission } from "../cloud-contract/view.ts";
import { aliases, bindings, transaction, type Binding } from "./state.ts";
import { identity, type Credentials } from "./credentials.ts";

type Service = Pick<BoardService, "confirmed" | "historyVersions" | "commits" | "worktreeCommits">;
const versionKey = (place: string, version: string) => "version:" + place + ":" + version;

export function encodePage(input: CommitPage, grant: Permission, target: Pick<Job, "slotId" | "kind">, identify: (key: string) => string,
  limit = pageLimit - 1024): GraphPage | undefined {
  if (!permitted(grant, target)) return;
  const page: GraphPage = { commits: [], more: input.more, shallow: input.shallow, omitted: 0 };
  const alias = (raw: string) => identify("commit:" + raw);
  let bytes = 128;
  for (const c of input.commits) {
    const value: GraphCommit = { id: alias(c.id), parents: c.parents.map(alias), committedAt: c.committedAt };
    if (grant.options.includes("oid")) value.oid = c.id;
    for (const k of ["subject", "author"] as const) {
      if (!grant.options.includes(k) || !c[k]) continue;
      if (graphCommit.shape[k].safeParse(c[k]).success) value[k] = c[k];
      else page.omitted++;
    }
    if (grant.options.includes("refs") && target.kind === "projectGraph") {
      value.refs = c.refs.filter(ref => {
        if (graphCommit.shape.refs.safeParse([ref]).success) return true;
        page.omitted++;
        return false;
      });
    }
    bytes += Buffer.byteLength(JSON.stringify(value)) + 1;
    if (bytes > limit || page.commits.length >= 100 || !graphCommit.safeParse(value).success) {
      if (!page.commits.length) return;
      page.more = true;
      break;
    }
    page.commits.push(value);
  }
  return page;
}

function active(db: DatabaseSync, slot: string) {
  return bindings(db).find(b => b.slot === slot && b.status === "active" && b.last &&
    b.permission && db.prepare("SELECT 1 FROM binding WHERE slot=? AND paired=1").get(slot));
}
export async function readJob(db: DatabaseSync, service: Service, input: unknown, deviceId: string,
  valid = () => true): Promise<Submission | undefined> {
  const j = job.safeParse(input).data;
  if (!j || Date.parse(j.until) <= Date.now() || !valid()) return;
  const b = active(db, j.slotId);
  if (!b?.permission || !permitted(b.permission, j)) return;
  const board = service.confirmed();
  if (!board.projects.some(p => p.id === b.project && p.monitoring) || board.scanning) return;
  const place = j.placeId && db.prepare("SELECT raw FROM aliases WHERE slot=? AND external=?").get(b.slot, j.placeId)?.raw;
  const registered = (r: typeof board.rows[number]) => r.projectId === b.project && !r.archived &&
    r.snapshot.presence === "registered" && !r.snapshot.bare && r.snapshot.worktreeId === place;
  const row = board.rows.find(registered);
  if (j.placeId && (!row || typeof place !== "string")) return;
  const origin = j.placeId ?? "project";
  const saved = db.prepare("SELECT raw FROM aliases WHERE slot=? AND external=?").get(b.slot, j.version)?.raw;
  if (typeof saved !== "string" || !saved.startsWith("version:" + origin + ":")) return;
  if (j.offset && !db.prepare("SELECT 1 FROM graph_position WHERE slot=? AND version=? AND offset=?")
    .get(b.slot, j.version, j.offset)) return;
  const envelope = { deviceId, job: j };
  try {
    const input = row ? await service.worktreeCommits(row.id, j.offset) : await service.commits(b.project, j.offset);
    if (!valid() || !active(db, b.slot) || Date.parse(j.until) <= Date.now()) return;
    const latest = service.confirmed();
    const current = latest.rows.find(registered);
    if (versionKey(origin, input.version) !== saved || row && (!current || row.snapshot.branch !== current.snapshot.branch ||
        row.snapshot.head !== current.snapshot.head || !j.offset && row.snapshot.head !== (input.commits[0]?.id ?? null))) {
      return { ...envelope, error: "changed" };
    }
    const page = transaction(db, () => {
      const value = encodePage(input, b.permission!, j, aliases(db, b.slot));
      if (value?.more) db.prepare("INSERT OR IGNORE INTO graph_position VALUES(?,?,?)")
        .run(b.slot, j.version, j.offset + value.commits.length);
      return value;
    });
    return submission.parse(page ? { ...envelope, page } : { ...envelope, error: "oversized" });
  } catch (e) {
    if (!valid()) return;
    return { ...envelope, error: e instanceof Error && "status" in e && e.status === 409 ? "changed" : "failed" };
  }
}

export function graphWorker(db: DatabaseSync, service: Service, file: string, credentials: Credentials, ready = () => true) {
  const { deviceId, secret } = credentials;
  const base = endpoint(credentials.target, "ingest").replace(/v1\/$/, "v2/");
  const seen = new Map<string, { scan: string; content: string; at: number }>();
  let closed = false, busy = false, controller = new AbortController(), after = 0;
  let retry: { data: Submission; automatic: boolean } | undefined;
  async function post(path: string, data: object) {
    const response = await fetch(base + path, { method: "POST", body: JSON.stringify(data), redirect: "error",
      headers: { "Content-Type": "application/json", Authorization: "Bearer " + secret },
      signal: AbortSignal.any([controller.signal, AbortSignal.timeout(9000)]) });
    if (!response.ok) {
      if (response.status === 429) after = Date.now() + (Number(response.headers.get("Retry-After")) || 15) * 1000;
      if ([400, 401, 403, 409, 410, 413].includes(response.status)) retry = undefined;
      throw new Error();
    }
    return response.json();
  }
  async function send() {
    if (!retry) return;
    if (!active(db, retry.data.job.slotId) || Date.parse(retry.data.job.until) <= Date.now()) { retry = undefined; return; }
    await post(retry.automatic ? "first" : "pages", retry.data);
    retry = undefined;
  }
  async function update(b: Binding, valid: () => boolean) {
    const scan = service.confirmed().projects.find(p => p.id === b.project && p.monitoring)?.observedAt;
    const old = seen.get(b.slot);
    if (!scan || old?.scan === scan && Date.now() - old.at < 86400000) return;
    const versions = await service.historyVersions(b.project);
    if (!valid() || !active(db, b.slot)) return;
    const data = transaction(db, () => {
      const identify = aliases(db, b.slot);
      const places: Record<string, string> = {};
      if (b.permission!.options.includes("worktreeGraph")) for (const [raw, version] of versions.places) {
        const place = identify(raw);
        places[place] = identify(versionKey(place, version));
      }
      return { deviceId, slotId: b.slot, places, ...(b.permission!.options.includes("projectGraph") &&
        { project: identify(versionKey("project", versions.project)) }) };
    });
    const content = JSON.stringify(data);
    if (old?.content === content && Date.now() - old.at < 86400000) { old.scan = scan; return; }
    const result = await post("roots", data);
    if (!valid()) return;
    seen.set(b.slot, { scan, content, at: Date.now() });
    if (data.project && result.prefetch === true) {
      const page = await readJob(db, service, { slotId: b.slot, kind: "projectGraph", version: data.project,
        requestId: randomUUID(), lease: randomUUID(), offset: 0, until: new Date(Date.now() + 30000).toISOString() }, deviceId, valid);
      if (page?.page && valid()) { retry = { data: page, automatic: true }; await send(); }
      else seen.delete(b.slot);
    }
  }
  async function tick() {
    if (busy || closed || !ready() || Date.now() < after) return;
    busy = true;
    const signal = controller.signal;
    const valid = () => !closed && !signal.aborted && identity(file) === credentials.fileId;
    try {
      const board = service.confirmed();
      if (!valid() || board.scanning || db.prepare("SELECT 1 FROM binding WHERE status='retiring'").get()) return;
      const list = bindings(db).filter(b => b.permission?.options.some(k => k.endsWith("Graph")) && active(db, b.slot));
      if (!list.length) return;
      await send();
      if (!valid()) return;
      const response = await post("poll", { deviceId });
      if (!valid()) return;
      if (response.job) {
        const data = await readJob(db, service, response.job, deviceId, valid);
        if (data && valid()) {
          if (data.error === "changed") seen.delete(data.job.slotId);
          retry = { data, automatic: false };
          await send();
        }
      }
      for (const b of list) {
        if (!valid() || service.confirmed().scanning || Date.now() < after) break;
        try { await update(b, valid); } catch { /* 他の枠の観測は継続する。 */ }
      }
    } catch { /* 現在値とは独立して次回再試行する。 */ }
    finally { busy = false; }
  }
  const timer = setInterval(() => void tick(), 15000);
  function cancel() { controller.abort(); controller = new AbortController(); retry = undefined; seen.clear(); }
  return { cancel, close() { closed = true; clearInterval(timer); cancel(); } };
}
