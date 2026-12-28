import { existsSync, lstatSync, mkdirSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { Repository } from "./model.ts";

export class StorageError extends Error {}

export function localPath(path: string) {
  return isAbsolute(path) && !/^[/\\]{2}/.test(path) &&
    (process.platform !== "win32" || /^[a-z]:[/\\]/i.test(path));
}

export function boardFile(option?: string) {
  return option === ":memory:" ? option :
    resolve(option ?? join(process.env.LOCALAPPDATA ?? join(homedir(), ".local", "share"), "WorktreeBoard", "board.sqlite"));
}

// 出力先の既存の親を実体パスで確認してからディレクトリを作る。
export function databasePath(option: string | undefined, repositories: Repository[], readOnly: boolean) {
  const file = boardFile(option);
  if (file === ":memory:" && !readOnly) return file;
  const refuse = () => { throw new StorageError("保存先にはリポジトリ外のローカルファイルを指定してください"); };
  if (!isAbsolute(file) || /^[/\\]{2}/.test(file)) refuse();
  for (const path of [file, file + "-wal", file + "-shm", file + "-journal"]) {
    const stat = lstatSync(path, { throwIfNoEntry: false });
    if (stat && (!stat.isFile() || stat.nlink !== 1)) refuse();
  }
  let parent = dirname(file);
  while (!existsSync(parent)) {
    if (dirname(parent) === parent) refuse();
    parent = dirname(parent);
  }
  for (let dir = realpathSync.native(parent); ; dir = dirname(dir)) {
    if (existsSync(join(dir, ".git")) || (existsSync(join(dir, "HEAD")) && existsSync(join(dir, "objects")))) refuse();
    if (dirname(dir) === dir) break;
  }
  for (const repo of repositories) {
    const rel = relative(repo.path, file);
    if (!isAbsolute(rel) && rel !== ".." && !rel.startsWith(".." + sep)) refuse();
  }
  if (!readOnly) mkdirSync(dirname(file), { recursive: true });
  return file;
}
