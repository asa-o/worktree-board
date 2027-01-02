import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { setImmediate } from "node:timers/promises";
import type { DatabaseSync } from "node:sqlite";
import type { Snapshot } from "../board/model.ts";
import { lookupWorktree } from "./database.ts";
import { canonical, disableLfs, discover, identityOf, snapshot, targetChanged } from "./inspect.ts";
import { branch, type Repository } from "./model.ts";
import { parseList } from "./parse.ts";
import { GitRemovalError, read, type Git } from "./read.ts";

export class RemovalBlocked extends Error {}

export function ensure(ok: unknown, reason = "登録先または Git の状態が変わりました。再取得してください。"): asserts ok {
  if (!ok) throw new RemovalBlocked(reason);
}

export function contains(root: string, path: string) {
  const rel = relative(root, path);
  return !isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep);
}

export function present(path: string) {
  return lstatSync(path, { throwIfNoEntry: false }) !== undefined;
}

function checkAdmin(common: string, admin: string, path: string) {
  ensure(canonical(path) === path && canonical(admin) === admin && canonical(common) === common &&
    dirname(admin) === join(common, "worktrees") && !contains(path, common) &&
    !contains(common, path) && !contains(path, canonical(process.cwd())) &&
    lstatSync(join(path, ".git")).isFile());
  // Git の双方向の対応を、作業場所と管理先の両側から確認する。
  const pointer = readFileSync(join(path, ".git"), "utf8").trimEnd();
  const back = readFileSync(join(admin, "gitdir"), "utf8").trimEnd();
  ensure(pointer.startsWith("gitdir: ") && canonical(resolve(path, pointer.slice(8))) === admin &&
    canonical(resolve(admin, back)) === join(path, ".git"));
  const busy = ["locked", "index.lock", "HEAD.lock", "MERGE_HEAD", "CHERRY_PICK_HEAD", "REVERT_HEAD",
    "REBASE_HEAD", "rebase-apply", "rebase-merge", "sequencer", "BISECT_START", "modules"];
  ensure(!busy.some(name => present(join(admin, name))), "Git の操作中、ロック中、またはサブモジュールの管理情報があります。");
}

// Git の通常の status では無視ファイルが見えない。ファイル名は確認用の例以外は応答にも DB にも残さない。
async function inventory(git: Git, path: string, signal?: AbortSignal) {
  const index = (await read(git, path, "ls-files", "-v", "-z")).split("\0").filter(Boolean);
  ensure(index.every(line => line.startsWith("H ")), "変更の検出を省略したファイルがあります。");
  const tracked = new Set(index.map(line => line.slice(2)));
  const listIgnored = () => read(git, path, "ls-files", "--others", "--ignored", "--exclude-standard", "-z");
  const before = await listIgnored();
  const ignored = new Set(before.split("\0").filter(Boolean));
  const examples = [...ignored].slice(0, 3);
  const count = ignored.size;
  const digest = createHash("sha256");
  let bytes = 0, visited = 0;
  async function visit(dir: string, prefix: string) {
    const names = readdirSync(dir).sort();
    ensure(!(names.includes("HEAD") && names.includes("objects") && names.includes("refs")), "内部に別の Git リポジトリがあります。");
    for (const name of names) {
      if (++visited % 250 === 0) {
        await setImmediate();
        signal?.throwIfAborted();
      }
      const file = join(dir, name);
      const key = prefix + name;
      const info = lstatSync(file, { bigint: true });
      ensure(info.isDirectory() || info.isFile(), "リンクや特殊なファイルがあります。リンク先を保護するため削除できません。");
      ensure(name.toLowerCase() !== ".git" || (key === ".git" && info.isFile()), "内部に別の Git リポジトリがあります。");
      if (info.isDirectory()) {
        ensure(canonical(file) === file);
        await visit(file, key + "/");
        continue;
      }
      if (key !== ".git") ensure(tracked.delete(key) || ignored.delete(key), "未追跡のファイルがあります。再取得してください。");
      bytes += Number(info.size);
      digest.update(JSON.stringify([key, String(info.ino), String(info.size), String(info.mtimeNs)]));
    }
  }
  await visit(path, "");
  ensure(!tracked.size && !ignored.size && before === await listIgnored(), "ファイルの状態が変わりました。再取得してください。");
  return { bytes, ignored: count, examples, digest: digest.digest("hex") };
}

function protectedBranch(repo: Repository, name: string) {
  return !branch.safeParse(name).success || ["main", "master", repo.target, ...Object.values(repo.parents),
    ...Object.values(repo.worktreeParents)].some(target => target?.toLowerCase() === name.toLowerCase());
}

async function localBranch(git: Git, repo: Repository, name: string, head: string) {
  const ref = "refs/heads/" + name;
  const output = await read(git, repo.path, "for-each-ref", "--format=%(objectname) %(refname) %(symref)", ref);
  return output === head + " " + ref + " \n";
}

// 確認時と実行直前に同じ照合を行う。同じパス・同じ先端で作り直されたツリーは管理先の世代で区別する。
export async function inspectRemoval(db: DatabaseSync, git: Git, repo: Repository, s: Snapshot, signal?: AbortSignal) {
  const { path, worktreeId, head } = s;
  ensure(worktreeId && head && !s.main && !s.bare && !s.locked && !s.prunable);
  const lookup = (common: string, admin: string, identity: string) => lookupWorktree(db, common, admin, identity);
  const data = await discover(repo, git, lookup, new Set(), new Set([path]));
  const current = data.entries.find(e => e.path === path);
  const common = data.commonDir;
  ensure(!data.issues.length && common && current?.identity && current.adminDir &&
    current.issues.every(issue => issue === "missing_ref" && current.base?.targetHead) &&
    !current.main && !current.bare && !current.locked && !current.prunable &&
    current.head === head && current.branch === s.branch && current.detached === s.detached &&
    current.target === s.target && current.targetHead === s.targetHead && current.integration.state === s.integration.state &&
    current.base?.target === s.base?.target && current.base?.targetHead === s.base?.targetHead &&
    current.base?.integration.state === s.base?.integration.state &&
    lookup(common, current.adminDir, current.identity) === worktreeId);
  const admin = current.adminDir;
  const base = current.base ?? current;
  ensure(base.target && base.targetHead && (!repo.target || base.target === repo.target) &&
    ["same", "included"].includes(base.integration.state), "基準ブランチへの取り込みを確認できません。");
  ensure(current.changes && !current.changes.tracked && !current.changes.untracked && !current.changes.conflicts,
    "未コミット変更または未追跡ファイルがあります。再取得してください。");
  ensure(current.branch || (current.detached && current.reachable), "ローカルブランチかタグから先端に到達できません。");
  ensure(!contains(path, canonical(repo.path)));
  checkAdmin(common, admin, path);
  const root = identityOf(path);
  signal?.throwIfAborted();
  const files = await inventory(git, path, signal);
  const branchSafe = !!s.branch && !protectedBranch(repo, s.branch) && await localBranch(git, repo, s.branch, head);
  const refs = await snapshot(git, repo.path);
  const list = parseList(refs.list);
  const entry = list.find(e => e.path === path);
  ensure(entry && !entry.main && !entry.bare && !entry.locked && !entry.prunable && entry.head === head &&
    entry.branch === s.branch && entry.detached === s.detached && !targetChanged(s, refs.refs) &&
    (!s.branch || refs.refs.get("refs/heads/" + s.branch) === head) &&
    !list.some(e => e !== entry && contains(path, e.path)));
  checkAdmin(common, admin, path);
  ensure(identityOf(admin) === current.identity && root === identityOf(path));
  return { ...files, admin, common, root, identity: current.identity,
    branchSafe: branchSafe && !list.some(e => e !== entry && e.branch === s.branch) };
}

export type RemovalInspection = Awaited<ReturnType<typeof inspectRemoval>>;

// 変更系の引数はここで固定し、通常の走査と同じ環境・フック制限で起動する。強制削除や直接の再帰削除は行わない。
export async function removeTree(git: Git, repo: Repository, path: string, checked: RemovalInspection) {
  checkAdmin(checked.common, checked.admin, path);
  ensure(identityOf(path) === checked.root && identityOf(checked.admin) === checked.identity);
  await git(repo.path, [...disableLfs, "-c", "status.showUntrackedFiles=all", "worktree", "remove", "--", path], "removal");
  if (present(path) || present(checked.admin)) throw new GitRemovalError("Git の削除後もフォルダまたは管理情報が残っています。");
}

// Git が途中で失敗しても管理先だけ消えていることがある。終了コードとは別に確認する。
export async function removalState(git: Git, repo: Repository, path: string, checked: RemovalInspection) {
  const list = parseList(await read(git, repo.path, "worktree", "list", "--porcelain", "-z"));
  const registered = list.some(entry => relative(entry.path, path) === "");
  const folder = present(path);
  if (!registered && !present(checked.admin)) return folder ? "residual" : "removed";
  return registered && folder && present(join(path, ".git")) ? "registered" : "inconsistent";
}

export async function removeBranch(git: Git, repo: Repository, s: Snapshot, checked: RemovalInspection) {
  const name = s.branch;
  ensure(checked.branchSafe && name && s.head && !protectedBranch(repo, name));
  const common = await read(git, repo.path, "rev-parse", "--path-format=absolute", "--git-common-dir");
  ensure(canonical(common.trimEnd()) === checked.common);
  const refs = await snapshot(git, repo.path);
  ensure(!targetChanged(s, refs.refs) && !parseList(refs.list).some(entry => entry.branch === name) &&
    await localBranch(git, repo, name, s.head));
  await git(repo.path, ["branch", "-d", "--", name], "removal");
  ensure(!(await snapshot(git, repo.path)).refs.has("refs/heads/" + name));
}
