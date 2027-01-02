import { realpathSync, statSync } from "node:fs";
import { isAbsolute, join, resolve } from "node:path";
import { safeSubject, type WorktreeId } from "../contracts.ts";
import { comparator, distanceTo } from "./compare.ts";
import {
  InspectionError, issueOf, type Discovery, type Inspection, type Issue, type Registration, type Repository, type Tracking,
} from "./model.ts";
import { parseList, parseRefs, parseStatus } from "./parse.ts";
import { read, type Git } from "./read.ts";

export type Lookup = (common: string, admin: string, identity: string) => WorktreeId | undefined;

export function canonical(path: string) {
  if (!isAbsolute(path) || /^[/\\]{2}/.test(path)) throw new InspectionError("unavailable");
  const value = realpathSync.native(path);
  return resolve(value).replace(/^[a-z]:/, drive => drive.toUpperCase());
}

export function identityOf(admin: string) {
  const info = statSync(admin, { bigint: true });
  return [info.dev, info.ino, info.birthtimeNs].join(":");
}

function indexVersion(admin: string) {
  if (statSync(join(admin, "index.lock"), { throwIfNoEntry: false })) throw new InspectionError("index_locked");
  const info = statSync(join(admin, "index"), { bigint: true, throwIfNoEntry: false });
  return info ? [info.ino, info.size, info.mtimeNs].join(":") : null;
}

export const disableLfs = ["-c", "filter.lfs.process=", "-c", "filter.lfs.clean=", "-c", "filter.lfs.required=true"];

async function changes(git: Git, row: Registration, admin: string) {
  const before = indexVersion(admin);
  if (!before && (row.head || row.locked)) throw new InspectionError("index_missing");

  // Git for Windows の標準 LFS 設定は起動させず、変換が必要なら status を失敗させる。
  const drivers = await git(row.path, ["config", "-z", "--name-only", "--get-regexp", "^filter\\..*\\.(clean|process)$"], true);
  if (drivers?.split("\0").some(key => key && !/^filter\.lfs\.(clean|process)$/.test(key))) {
    throw new InspectionError("external_filter");
  }
  const index = await read(git, row.path, "ls-files", "--stage", "-z");
  if (/(^|\0)160000 /.test(index)) throw new InspectionError("submodule");
  const status = parseStatus(await read(git, row.path,
    ...disableLfs,
    "status", "--porcelain=v2", "-z", "--branch", "--untracked-files=normal", "--no-ahead-behind", "--ignore-submodules=none"));
  if (status.head !== row.head || status.branch !== row.branch || indexVersion(admin) !== before) {
    throw new InspectionError("unstable");
  }
  return status.counts;
}

function pending(row: Inspection, issue: Issue) {
  row.integration = { state: "pending", reason: issue };
  if (!row.issues.includes(issue)) row.issues.push(issue);
}

export type Comparison = Pick<Inspection, "target" | "targetHead" | "originHead" | "base" | "branch" | "tracking">;

export function targetChanged(row: Comparison, refs: Map<string, string>, tracking?: Map<string, Tracking | null>) {
  if (tracking && row.branch) {
    const next = tracking.get(row.branch);
    if (row.tracking?.name !== next?.name || row.tracking?.head !== next?.head) return true;
  }
  if (row.base && row.base.targetHead !== (refs.get("refs/heads/" + row.base.target) ?? null)) return true;
  if (!row.target) return false;
  return row.targetHead !== (refs.get("refs/heads/" + row.target) ?? null) ||
    row.originHead !== (refs.get("refs/remotes/origin/" + row.target) ?? null);
}

function unstable(row: Inspection, original: Registration, current: Registration | undefined,
  { refs, tracking }: Awaited<ReturnType<typeof snapshot>>) {
  if (row.issues.includes("unstable") || JSON.stringify(original) !== JSON.stringify(current)) return true;
  if (row.branch && !row.prunable && row.head !== (refs.get("refs/heads/" + row.branch) ?? null)) return true;
  return targetChanged(row, refs, tracking);
}

// 同じリポジトリの同じ走査内に限り、固定したコミットの情報を共有する。
function commits(git: Git, cwd: string, shallow: boolean, config: Repository) {
  async function describe(head: string) {
    const text = await read(git, cwd, "show", "-s", "--no-show-signature", "--no-notes",
      "--no-decorate", "--format=%cI%x00%s", head, "--");
    const [date, subject] = text.split("\0");
    if (!date || !Number.isFinite(Date.parse(date)) || subject === undefined) throw new InspectionError("invalid_output");
    return { committedAt: new Date(date).toISOString(), subject: safeSubject(subject) };
  }
  const compare = comparator(git, cwd, shallow, config.mappings);
  const subjects = new Map<string, ReturnType<typeof describe>>();
  const comparisons = new Map<string, ReturnType<typeof compare>>();
  return {
    describe(head: string) {
      if (!subjects.has(head)) subjects.set(head, describe(head));
      return subjects.get(head)!;
    },
    compare(head: string, target: string) {
      const key = head + ":" + target;
      if (!comparisons.has(key)) comparisons.set(key, compare(head, target));
      return comparisons.get(key)!;
    },
  };
}

async function inspectTree(git: Git, config: Repository, common: string, entry: Registration,
  refs: Map<string, string>, { describe, compare }: ReturnType<typeof commits>, lookup: Lookup) {
  const row: Inspection = {
    ...entry, adminDir: null, identity: null, target: null, targetHead: null, originHead: null,
    integration: { state: "pending", reason: "no_target" }, changes: null, issues: [], reachable: null,
  };
  try {
    if (entry.prunable) throw new InspectionError("prunable");
    row.path = canonical(entry.path);
    let admin: string;
    if (entry.bare) {
      if (row.path !== common) throw new InspectionError("different_repository");
      admin = common;
    } else {
      const dirs = (await read(git, row.path, "rev-parse", "--path-format=absolute",
        "--git-common-dir", "--absolute-git-dir", "--show-toplevel")).replace(/\n$/, "").split("\n");
      if (dirs.length !== 3 || canonical(dirs[0]!) !== common || canonical(dirs[2]!) !== row.path) {
        throw new InspectionError("different_repository");
      }
      admin = canonical(dirs[1]!);
    }
    row.identity = identityOf(admin);
    if (!entry.main && !entry.bare) row.rootIdentity = identityOf(row.path);
    row.adminDir = admin;
    if (entry.bare) {
      row.integration = { state: "pending", reason: "bare" };
      return row;
    }
    const id = lookup(common, admin, row.identity);
    const parent = entry.branch && Object.hasOwn(config.parents, entry.branch) ? config.parents[entry.branch] : undefined;
    row.target = (id && config.worktreeParents[id]) ?? parent ?? config.target ?? null;
    if (row.target) {
      row.targetHead = refs.get("refs/heads/" + row.target) ?? null;
      row.originHead = refs.get("refs/remotes/origin/" + row.target) ?? null;
    }
    try {
      row.changes = await changes(git, row, admin);
    } catch (error) {
      row.issues.push(issueOf(error));
    }

    if (row.head) {
      try { Object.assign(row, await describe(row.head)); }
      catch (error) { row.issues.push(issueOf(error)); }
    }
    if (!row.head) {
      row.integration = { state: "pending", reason: "unborn" };
    } else if (row.targetHead) {
      row.integration = await compare(row.head, row.targetHead);
    } else if (row.target) {
      pending(row, "missing_ref");
    }
    if (row.head && config.target && config.target !== row.target) {
      const target = config.target;
      const targetHead = refs.get("refs/heads/" + target) ?? null;
      try {
        if (!targetHead) throw new InspectionError("missing_ref");
        row.base = { target, targetHead, integration: await compare(row.head, targetHead) };
      } catch (error) {
        const reason = issueOf(error);
        row.issues.push(reason);
        row.base = { target, targetHead, integration: { state: "pending", reason } };
      }
    }
    if (row.head && row.detached) {
      row.reachable = Boolean((await read(git, row.path, "for-each-ref", "--count=1", "--format=%(objectname)",
        "--contains=" + row.head, "refs/heads/", "refs/tags/")).trim());
    }
    if (row.identity !== identityOf(admin) || row.issues.includes("unstable")) throw new InspectionError("unstable");
  } catch (error) {
    const issue = issueOf(error);
    if (issue === "unstable") row.changes = null;
    pending(row, issue);
    // 初回から作業フォルダがなくても、登録先の Git で先端の件名だけ読める場合がある。
    if (!row.identity && row.head && !row.bare) {
      try { Object.assign(row, await describe(row.head)); }
      catch { /* 先端のオブジェクトもなければ登録情報だけを残す。 */ }
    }
  }
  return row;
}

// 追跡先を優先する。上流が未設定のときだけ origin または唯一のリモートの同名枝を使う。
// URL は取得せず、参照がまだない場合も設定されている名前を返す。
async function trackingRefs(git: Git, cwd: string, list: string, repo: Repository,
  refs: Map<string, string>, upstreams: Map<string, string>) {
  const result = new Map<string, Tracking | null>();
  let remotes: string[] | undefined;
  for (const { main, bare, branch } of parseList(list)) {
    if (!branch || bare || (!main && branch !== repo.target)) continue;
    result.set(branch, null);
    let ref = upstreams.get(branch);
    if (!ref) {
      remotes ??= (await read(git, cwd, "remote")).split("\n").filter(Boolean);
      const remote = remotes.includes("origin") ? "origin" : remotes.length === 1 ? remotes[0] : null;
      if (!remote) continue;
      ref = "refs/remotes/" + remote + "/" + branch;
    }
    if (ref.startsWith("refs/remotes/")) result.set(branch, { name: ref.slice(13), head: refs.get(ref) ?? null });
  }
  return result;
}

export async function snapshot(git: Git, cwd: string, track?: Repository) {
  const list = await read(git, cwd, "worktree", "list", "--porcelain", "-z");
  const upstreams = new Map<string, string>();
  const format = "--format=%(objectname) %(refname)" + (track ? " %(upstream)" : "");
  const refs = parseRefs(await read(git, cwd, "for-each-ref", format, "refs/heads/",
    track ? "refs/remotes/" : "refs/remotes/origin/"), upstreams);
  const tracking = track && await trackingRefs(git, cwd, list, track, refs, upstreams);
  return { list, refs, tracking };
}

async function parallel<T, R>(items: T[], processItem: (item: T) => Promise<R>): Promise<R[]> {
  let position = 0;
  const results: R[] = [];
  const worker = async () => {
    while (position < items.length) {
      const index = position++;
      results[index] = await processItem(items[index]!);
    }
  };
  await Promise.all(Array.from({ length: Math.min(4, items.length) }, worker));
  return results;
}

export async function discover(config: Repository, git: Git, lookup: Lookup, seen: Set<string>,
  focus?: Set<string>, previous?: Map<string, Comparison>, trackMain = false): Promise<Discovery> {
  const result: Discovery = { config, commonDir: null, entries: [], candidates: [], issues: [], attempts: 0 };
  try {
    const cwd = canonical(config.path);
    const dirs = (await read(git, cwd, "rev-parse", "--path-format=absolute", "--git-common-dir",
      "--is-shallow-repository")).trimEnd().split("\n");
    if (dirs.length !== 2 || !["true", "false"].includes(dirs[1]!)) throw new InspectionError("invalid_output");
    const common = canonical(dirs[0]!);
    if (process.platform === "win32" && [...seen].some(path => path !== common && path.toLowerCase() === common.toLowerCase())) {
      throw new InspectionError("identity_conflict");
    }
    result.commonDir = common;
    if (seen.has(common)) throw new InspectionError("duplicate");
    seen.add(common);
    for (let attempt = 1; attempt <= 2; attempt++) {
      result.attempts = attempt;
      const start = await snapshot(git, cwd, trackMain ? config : undefined);
      const all = parseList(start.list);
      // 指定場所に加え、同じ参照一覧で比較先の更新が分かった場所も再判定する。
      const paths = new Set(focus);
      if (focus?.size) for (const entry of all) {
        const prior = previous?.get(entry.path);
        if (prior && targetChanged(prior, start.refs, start.tracking)) paths.add(entry.path);
      }
      const selected = focus?.size ? all.filter(entry => paths.has(entry.path)) : undefined;
      // 優先走査中に対象が移動・消失したら、登録全体を照合し直す。
      const registrations = selected && selected.length === paths.size ? selected : all;
      result.focused = registrations.length < all.length;
      const cache = commits(git, cwd, dirs[1] === "true", config);
      result.candidates = [...start.refs.keys()].filter(ref => ref.startsWith("refs/heads/")).map(ref => ref.slice(11));
      const rows = await parallel(registrations, entry => inspectTree(git, config, common, entry, start.refs, cache, lookup));
      if (start.tracking) for (const row of rows) {
        const remote = row.branch ? start.tracking.get(row.branch) : undefined;
        if (remote === undefined) continue;
        row.tracking = remote ? { ...remote } : null;
        if (!row.head || !row.tracking?.head || (dirs[1] === "true" && row.head !== row.tracking.head)) continue;
        try { row.tracking.distance = await distanceTo(git, cwd, row.head, row.tracking.head); }
        catch (error) {
          // 差分だけ不明。取り込みや変更数の判定には影響させない。
          if (!(error instanceof InspectionError)) throw error;
        }
      }
      const end = await snapshot(git, cwd, trackMain ? config : undefined);
      const current = new Map(parseList(end.list).map(entry => [entry.path, entry]));
      const affected = rows.filter((row, i) => {
        const original = registrations[i]!;
        return unstable(row, original, current.get(original.path), end);
      });
      const changed = start.list !== end.list || affected.length > 0;
      if (changed && attempt === 1) continue;
      if (changed) {
        result.issues.push("unstable");
        for (const row of affected) {
          row.changes = null;
          row.reachable = null;
          delete row.base;
          delete row.tracking;
          pending(row, "unstable");
        }
      }
      const admins = new Set<string>();
      for (const row of rows) {
        if (!row.adminDir) continue;
        const key = process.platform === "win32" ? row.adminDir.toLowerCase() : row.adminDir;
        if (admins.has(key)) throw new InspectionError("identity_conflict");
        admins.add(key);
      }
      result.entries = rows;
      break;
    }
  } catch (error) {
    result.issues.push(issueOf(error));
  }
  return result;
}
