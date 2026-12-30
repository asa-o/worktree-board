import { createHash } from "node:crypto";
import { safeSubject } from "../contracts.ts";
import { canonical } from "./inspect.ts";
import { InspectionError, oid, type Registration } from "./model.ts";
import { parseList } from "./parse.ts";
import { read, type Git } from "./read.ts";

export interface CommitRef {
  kind: "branch" | "remote" | "tag" | "detached";
  name: string;
}

export interface Commit {
  id: string;
  parents: string[];
  committedAt: string;
  author: string | null;
  subject: string | null;
  refs: CommitRef[];
}

export interface CommitPage {
  commits: Commit[];
  more: boolean;
  version: string;
  shallow: boolean;
}

const pageSize = 100;

// 参照名にはカンマなどを使えるため、装飾済みのログを区切り文字で推測しない。
function labels(refs: string, detached: string[]) {
  const byId = new Map<string, CommitRef[]>();
  function add(id: string, kind: CommitRef["kind"], label: string) {
    const values = byId.get(id) ?? [];
    values.push({ kind, name: safeSubject(label) ?? "名前を非表示" });
    byId.set(id, values);
  }
  for (const line of refs.split("\n")) {
    if (!line) continue;
    const [id, peeled, ref, symbolic] = line.split("\0");
    if (symbolic) continue; // origin/HEAD などの別名は省く。
    if (!ref || symbolic === undefined) throw new InspectionError("invalid_output");
    const commit = oid.parse(peeled || id);
    if (ref.startsWith("refs/heads/")) add(commit, "branch", ref.slice(11));
    if (ref.startsWith("refs/remotes/")) add(commit, "remote", ref.slice(13));
    if (ref.startsWith("refs/tags/")) add(commit, "tag", ref.slice(10));
  }
  for (const id of detached) add(id, "detached", "detached HEAD");
  return byId;
}

type Worktree = Pick<Registration, "path" | "branch" | "head">;

async function snapshot(git: Git, cwd: string, common: string, worktree?: Worktree) {
  const [dir, shallow] = (await read(git, cwd, "rev-parse", "--path-format=absolute",
    "--git-common-dir", "--is-shallow-repository")).trimEnd().split("\n");
  if (!dir || canonical(dir) !== common) throw new InspectionError("different_repository");
  if (shallow !== "true" && shallow !== "false") throw new InspectionError("invalid_output");
  const [refs, worktrees] = await Promise.all([
    read(git, cwd, "for-each-ref", "--format=%(objectname)%00%(*objectname)%00%(refname)%00%(symref)",
      "refs/heads/", "refs/remotes/", "refs/tags/"),
    read(git, cwd, "worktree", "list", "--porcelain", "-z"),
  ]);
  const entries = parseList(worktrees);
  // 同じ先端の別ブランチへの切り替えも参照一覧だけでは検出できない。
  if (worktree && !entries.some(w => !w.bare && !w.prunable && w.path === worktree.path &&
      w.branch === worktree.branch && w.head === worktree.head)) throw new InspectionError("unstable");
  const detached = [...new Set(entries.flatMap(w => w.detached && w.head ? [w.head] : []))];
  const base = createHash("sha256").update(JSON.stringify([refs, detached, shallow]));
  const versionFor = (w?: Worktree) => base.copy().update(JSON.stringify([w?.branch, w?.head])).digest("hex");
  return { refs, detached, entries, shallow: shallow === "true", version: versionFor(worktree), versionFor };
}

// 参照の読み取りはリポジトリごとにまとめる。各場所の祖先は閲覧時だけ取得する。
export async function graphVersions(git: Git, cwd: string, common: string, rows: (Worktree & { worktreeId: string | null })[]) {
  const state = await snapshot(git, cwd, common);
  const places = new Map<string, string>();
  for (const row of rows) {
    if (row.worktreeId && state.entries.some(e => !e.bare && !e.prunable && e.path === row.path &&
      e.head === row.head && e.branch === row.branch)) places.set(row.worktreeId, state.versionFor(row));
  }
  return { project: state.version, places };
}

function parseCommits(log: string, refs: Map<string, CommitRef[]>) {
  const fields = log.split("\0");
  if (fields.pop() !== "" || fields.length % 5) throw new InspectionError("invalid_output");
  const commits: Commit[] = [];
  for (let i = 0; i < fields.length; i += 5) {
    const id = oid.parse(fields[i]);
    const parents = fields[i + 1] ? fields[i + 1]!.split(" ").map(p => oid.parse(p)) : [];
    const date = Date.parse(fields[i + 2]!);
    if (!Number.isFinite(date)) throw new InspectionError("invalid_output");
    commits.push({ id, parents, committedAt: new Date(date).toISOString(), author: safeSubject(fields[i + 3]!),
      subject: safeSubject(fields[i + 4]!), refs: refs.get(id) ?? [] });
  }
  return commits;
}

// 表示要求時だけ読む。観測履歴や作業の取り込み判定には使わず、本文・メールアドレスも取得しない。
export async function readGraph(git: Git, cwd: string, common: string, offset: number, worktree?: Worktree): Promise<CommitPage> {
  const start = await snapshot(git, cwd, common, worktree);
  const refs = labels(start.refs, start.detached);
  const tips = worktree ? (worktree.head ? [oid.parse(worktree.head)] : []) :
    refs.size ? ["--branches", "--remotes", "--tags", ...start.detached] : [];
  const log = tips.length ? await read(git, cwd, "log", "--no-patch", "--no-show-signature", "--no-notes",
    "--no-decorate", "--no-color", "--topo-order", "--skip=" + offset, "--max-count=" + (pageSize + 1),
    "--encoding=UTF-8", "-z", "--format=%H%x00%P%x00%cI%x00%an%x00%s",
    ...tips, "--") : "";
  if (start.version !== (await snapshot(git, cwd, common, worktree)).version) throw new InspectionError("unstable");
  const commits = parseCommits(log, refs);
  return { commits: commits.slice(0, pageSize), more: commits.length > pageSize, version: start.version, shallow: start.shallow };
}
