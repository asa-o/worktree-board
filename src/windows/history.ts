import { randomUUID } from "node:crypto";
import { isDeepStrictEqual } from "node:util";
import type { DatabaseSync } from "node:sqlite";
import type { BoardService } from "../board/service.ts";
import { encodePage } from "../cloud/graphs.ts";
import { pageRequest, pageResult, permissionFor, type PageResult } from "../cloud-contract/reader.ts";
import { access, decodeSnapshot, matches, packetId, type Access } from "../cloud-contract/windows.ts";

type Service = Pick<BoardService, "confirmed" | "historyVersions" | "commits" | "worktreeCommits">;

// 送信側が作成した一覧を起点にする。依頼からローカル ID、Git の引数、読み出し位置を受け取らない。
export async function historySource(db: DatabaseSync, service: Service, approved: Access,
  current: () => Access | string, clock = Date.now) {
  const grant = access.parse(approved);
  const stream = [grant.boardId, grant.pc, grant.generation, grant.slot, grant.epoch].join("/");
  const state = db.prepare("SELECT project,body,seq,held FROM stream WHERE id=?").get(stream);
  if (!state || state.held || typeof state.project !== "string" || !(state.body instanceof Uint8Array)) return;
  const snapshot = decodeSnapshot(state.body, grant);
  if (!snapshot || snapshot.quality !== "complete" || snapshot.seq !== state.seq ||
      !grant.options.some(k => k === "worktreeGraph" || k === "projectGraph")) return;
  const project = state.project, version = packetId(snapshot);
  const board = service.confirmed(), observed = board.projects.find(p => p.id === project)?.observedAt;
  const valid = () => {
    const active = current();
    const latest = service.confirmed();
    const registration = latest.projects.find(p => p.id === project);
    const row = db.prepare("SELECT seq,held FROM stream WHERE id=?").get(stream);
    return !!row && row.seq === snapshot.seq && !row.held && isDeepStrictEqual(active, grant) &&
      !!registration?.monitoring && !registration.localOnly && !latest.scanning && !!observed &&
      registration.observedAt === observed && clock() < Date.parse(snapshot.capturedAt) + 30 * 86400000;
  };
  if (!valid()) return;
  const versions = await service.historyVersions(project);
  if (!valid()) return;
  const targets = new Map<string, { local: string; revision: string; head: string | null; generation: number | null }>();
  if (grant.options.includes("projectGraph")) {
    targets.set("project", { local: project, revision: versions.project, head: null, generation: null });
  }
  if (grant.options.includes("worktreeGraph")) for (const row of board.rows) {
    const s = row.snapshot;
    if (row.projectId !== project || row.archived || !s.worktreeId || s.presence !== "registered" || s.bare) continue;
    const revision = versions.places.get(s.worktreeId);
    const place = db.prepare("SELECT external FROM alias WHERE stream=? AND local=?")
      .get(stream, JSON.stringify([s.worktreeId, s.generation]))?.external;
    if (revision && typeof place === "string" && snapshot.rows.some(r => r.placeId === place)) {
      targets.set(place, { local: row.id, revision, head: s.head, generation: s.generation });
    }
  }

  const aliases = new Map<string, string>();
  function identify(raw: string): string {
    const found = aliases.get(raw);
    if (found) return found;
    const value = randomUUID();
    aliases.set(raw, value);
    return value;
  }
  const positions = new Map<string, { key: string; offset: number }>();
  const pending = new Map<string, Promise<PageResult | undefined>>();
  return async function answer(input: unknown) {
    const job = pageRequest.safeParse(input).data;
    if (!job || !matches(grant, { ...job, slot: job.query.slot }) ||
        job.query.version !== version || !grant.options.includes(job.query.kind)) return;
    const { placeId, cursor, kind } = job.query;
    const key = placeId ?? "project", target = targets.get(key);
    const position = cursor ? positions.get(cursor) : { key, offset: 0 };
    if (!target || !position || key !== position.key) return;
    const until = Date.parse(job.until), expires = Date.parse(job.expiresAt);
    const allowed = () => {
      const now = clock();
      if (until <= now || until > now + 30000 || until > expires || expires > now + 90000 || !valid()) return false;
      return !placeId || service.confirmed().rows.some(r => !r.archived && r.id === target.local &&
        r.projectId === project && r.snapshot.generation === target.generation && r.snapshot.head === target.head &&
        r.snapshot.presence === "registered" && !r.snapshot.bare);
    };
    if (!allowed()) return;
    const { offset } = position;
    const requestKey = [key, offset, job.lease].join("/");
    const existing = pending.get(requestKey);
    if (existing) return existing;
    const read = async () => {
      const data = placeId ? await service.worktreeCommits(target.local, offset) : await service.commits(target.local, offset);
      if (!allowed() || data.version !== target.revision ||
          placeId && !offset && (data.commits[0]?.id ?? null) !== target.head) return;
      const page = encodePage(data, permissionFor(grant), { kind, slotId: grant.slot }, identify);
      if (!page) return;
      const next = page.more ? identify("cursor:" + key + ":" + (offset + page.commits.length)) : null;
      if (next) positions.set(next, { key, offset: offset + page.commits.length });
      return pageResult.parse({ root: identify("root:" + key), page, next });
    };
    const result = read().finally(() => pending.delete(requestKey));
    pending.set(requestKey, result);
    return result;
  };
}
