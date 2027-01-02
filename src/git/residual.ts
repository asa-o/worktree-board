import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { setImmediate } from "node:timers/promises";
import type { BoardRow } from "../board/model.ts";
import { canonical, identityOf, snapshot } from "./inspect.ts";
import { oid, type Repository } from "./model.ts";
import { parseList } from "./parse.ts";
import { read, type Git } from "./read.ts";
import { contains, ensure, present } from "./remove.ts";

const changed = "登録終了後に別の作業場所が作られたか、ファイルが変更されています。削除できません。";
const unsafe = "リンク、特殊ファイルまたは別の Git リポジトリがあるため削除できません。";

// 詳細の入口だけを判定する。実行権限は与えず、確認時と実行時に履歴から照合し直す。
export function hasResidual(row: BoardRow) {
  const s = row.snapshot;
  if (row.archived !== "ended" || row.id !== s.worktreeId || s.main || s.bare) return false;
  try { return !!lstatSync(s.path, { throwIfNoEntry: false })?.isDirectory() && !present(join(s.path, ".git")); }
  catch { return false; }
}

function safeRoot(path: string, common: string, admin: string, repo: Repository) {
  ensure(canonical(path) === path && lstatSync(path).isDirectory() && dirname(admin) === join(common, "worktrees") &&
    !contains(common, path) && !contains(path, common) && !contains(path, canonical(repo.path)) &&
    !contains(path, canonical(process.cwd())) && !present(admin) && !present(join(path, ".git")), changed);
  return identityOf(path);
}

function matchesBlob(data: Buffer, id: string) {
  const hash = (bytes: Buffer) => createHash(id.length === 40 ? "sha1" : "sha256")
    .update("blob " + bytes.length + "\0").update(bytes).digest("hex");
  if (hash(data) === id) return true;
  // Windows のテキストのチェックアウトでは CRLF に変換されることがある。
  return !data.includes(0) && data.includes("\r\n") &&
    hash(Buffer.from(data.toString("latin1").replaceAll("\r\n", "\n"), "latin1")) === id;
}

// 既に消えた .gitignore も最終コミットから取得する。対象のフォルダや index には書き込まない。
async function checkIgnored(git: Git, repo: Repository, common: string, rules: Map<string, string>,
  folders: Set<string>, unknown: string[]) {
  if (!unknown.length) return;
  const temp = mkdtempSync(join(tmpdir(), "wtb-ignore-"));
  const created = new Set([temp]);
  const files: string[] = [];
  try {
    for (const [prefix, blob] of rules) {
      if (!folders.has(prefix)) continue;
      let dir = temp;
      for (const part of prefix.split("/").filter(Boolean)) {
        dir = join(dir, part);
        if (!created.has(dir)) { mkdirSync(dir); created.add(dir); }
      }
      const file = join(dir, ".gitignore");
      writeFileSync(file, await read(git, repo.path, "cat-file", "blob", blob), { flag: "wx" });
      files.push(file);
    }
    const output = await git(temp, ["--git-dir=" + common, "--work-tree=" + temp,
      "check-ignore", "--no-index", "--stdin", "-z"], true, unknown.join("\0") + "\0");
    const ignored = new Set(output?.split("\0"));
    ensure(unknown.every(name => ignored.has(name)), "無視対象と確認できない未追跡ファイルがあります。");
  } finally {
    for (const file of files) unlinkSync(file);
    for (const dir of [...created].reverse()) rmdirSync(dir);
  }
}

interface Entry { file: string; directory: boolean; stamp: string }
function stamp(file: string, directory: boolean) {
  const info = lstatSync(file, { bigint: true });
  ensure(directory ? info.isDirectory() : info.isFile() && info.nlink === 1n, unsafe);
  return [info.dev, info.ino, info.birthtimeNs, ...(directory ? [] : [info.size, info.mtimeNs, info.ctimeNs])].join(":");
}

export async function inspectResidual(db: DatabaseSync, git: Git, repo: Repository, row: BoardRow, signal?: AbortSignal) {
  const s = row.snapshot;
  const { path, head } = s;
  ensure(hasResidual(row), "フォルダが既にないか、Git に再登録されています。再取得してください。");
  ensure(s.worktreeId && s.presence === "registered" && head && !s.locked && s.changes &&
    !s.changes.tracked && !s.changes.untracked && !s.changes.conflicts, "登録終了前の変更なしの記録を確認できません。");
  const saved = db.prepare(`SELECT r.common_dir,w.admin_dir,w.first_seen,w.last_seen,w.ended_at,
    (SELECT json_extract(payload,'$.rootIdentity') FROM observations WHERE worktree_id=w.id
     AND json_extract(payload,'$.presence')='registered' ORDER BY id DESC LIMIT 1) AS root
    FROM worktrees w JOIN repositories r ON r.id=w.repo_id
    WHERE w.id=? AND w.repo_id=? AND w.generation=? AND w.path=? AND w.ended_at IS NOT NULL
    AND NOT EXISTS (SELECT 1 FROM worktrees newer WHERE newer.id<>w.id AND newer.path=w.path COLLATE NOCASE
      AND (newer.ended_at IS NULL OR newer.first_seen>=w.ended_at))`).get(row.id, row.projectId, s.generation, path);
  ensure(saved && saved.ended_at === row.endedAt, changed);
  const admin = String(saved.admin_dir);
  const common = canonical((await read(git, repo.path, "rev-parse", "--path-format=absolute", "--git-common-dir")).trimEnd());
  ensure(common === saved.common_dir, changed);
  const root = safeRoot(path, common, admin, repo);
  const legacy = !saved.root;
  ensure(legacy ? lstatSync(path).birthtimeMs <= Date.parse(String(saved.first_seen)) + 1 : root === saved.root, changed);
  const target = repo.target ?? repo.worktreeParents[s.worktreeId] ?? (s.branch && repo.parents[s.branch]);
  ensure(target, "現在の基準ブランチを設定してください。");
  const refs = await snapshot(git, repo.path);
  const tip = refs.refs.get("refs/heads/" + target);
  ensure(tip && await git(repo.path, ["merge-base", "--is-ancestor", oid.parse(head), tip], true) !== null,
    "最後の先端が現在の基準ブランチに取り込まれていません。");
  const tracked = new Map<string, string>();
  const rules = new Map<string, string>();
  for (const line of (await read(git, repo.path, "ls-tree", "-r", "-z", head)).split("\0")) {
    if (!line) continue;
    const match = /^100(?:644|755) blob ([0-9a-f]+)\t(.+)$/s.exec(line);
    ensure(match, unsafe);
    const key = match[2]!, blob = oid.parse(match[1]);
    tracked.set(key, blob);
    if (key === ".gitignore" || key.endsWith("/.gitignore")) rules.set(key.slice(0, -10), blob);
  }
  const entries: Entry[] = [];
  const folders = new Set<string>();
  const unknown: string[] = [];
  const digest = createHash("sha256");
  let bytes = 0, files = 0;
  // 最終観測後に作られた項目は、無視対象でも消さない。DB の時刻はミリ秒単位。
  const cutoff = Date.parse(String(saved.last_seen)) + 1;
  async function visit(dir: string, prefix: string) {
    ensure(canonical(dir) === dir, unsafe);
    const folder = stamp(dir, true);
    folders.add(prefix);
    const names = readdirSync(dir).sort();
    ensure(!(names.includes("HEAD") && names.includes("objects") && names.includes("refs")), unsafe);
    for (const name of names) {
      if (entries.length % 250 === 0) { await setImmediate(); signal?.throwIfAborted(); }
      ensure(!/^\.git[ .]*$/i.test(name) && !/[\\:]/.test(name), unsafe);
      const file = join(dir, name), key = prefix + name;
      const info = lstatSync(file);
      ensure(info.isFile() || info.isDirectory(), unsafe);
      ensure(info.birthtimeMs <= cutoff, changed);
      if (info.isDirectory()) {
        await visit(file, key + "/");
        continue;
      }
      const value = stamp(file, false);
      const blob = tracked.get(key);
      if (blob) {
        ensure(info.size <= 128 * 1024 * 1024 && matchesBlob(readFileSync(file), blob),
          "最終コミットと一致しないファイルか、照合できない大きなファイルがあります。");
      } else {
        ensure(info.mtimeMs <= cutoff, changed);
        unknown.push(key);
      }
      entries.push({ file, directory: false, stamp: value });
      bytes += info.size;
      files++;
    }
    entries.push({ file: dir, directory: true, stamp: folder });
  }
  await visit(path, "");
  await checkIgnored(git, repo, common, rules, folders, unknown);
  for (const entry of entries) digest.update(JSON.stringify(entry));
  const latest = await snapshot(git, repo.path);
  ensure(latest.refs.get("refs/heads/" + target) === tip &&
    !parseList(latest.list).some(entry => contains(path, entry.path)) &&
    safeRoot(path, common, admin, repo) === root, changed);
  return { entries, root, common, admin, tip, target, legacy, bytes, files, ignored: unknown.length,
    examples: unknown.slice(0, 3), digest: digest.digest("hex") };
}

// 再照合したファイルだけを削除し、空のディレクトリを下から外す。追加されたファイルを巻き込まない。
export async function removeResidual(repo: Repository, path: string, checked: Awaited<ReturnType<typeof inspectResidual>>) {
  const { root, common, admin, entries } = checked;
  for (const [index, entry] of entries.entries()) {
    if (index % 250 === 0) {
      await setImmediate();
      ensure(safeRoot(path, common, admin, repo) === root, changed);
    }
    ensure(!present(join(path, ".git")) && !present(admin) && canonical(dirname(entry.file)) === dirname(entry.file) &&
      stamp(entry.file, entry.directory) === entry.stamp, changed);
    if (entry.directory) rmdirSync(entry.file);
    else unlinkSync(entry.file);
  }
  ensure(!present(path), changed);
}
