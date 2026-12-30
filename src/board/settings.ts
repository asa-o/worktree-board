import { randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { dirname, extname, resolve } from "node:path";
import { StorageError } from "../git/database.ts";
import { parseConfig, type Repository } from "../git/model.ts";
import { databasePath, localPath } from "../git/storage.ts";
import type { Retention } from "./model.ts";

export class RequestError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

export { localPath };

export function settings(file?: string) {
  if (file && (extname(file).toLowerCase() !== ".json" || !localPath(file))) {
    throw new StorageError("設定にはリポジトリ外のローカル JSON ファイルを指定してください");
  }
  const read = () => file && existsSync(file) ? readFileSync(file, "utf8") : null;
  const base = file ? dirname(file) : process.cwd();
  if (file) databasePath(file, [], true);
  let text = read();
  const input = text === null ? { repositories: [] } : JSON.parse(text.replace(/^\uFEFF/, ""));
  let repositories = parseConfig(input, base);
  let days: Retention | undefined = input.retention;
  let threshold: number | undefined = input.inactivityDays;
  // 段階1の相対パスは設定ファイルを基準とした表記のまま保持する。
  const sourcePaths = new Map(repositories.map((r, index) => [r.path, input.repositories[index].path as string]));
  if (repositories.some(repo => !localPath(repo.path)) || new Set(repositories.map(r => r.path)).size !== repositories.length) {
    throw new StorageError("設定のパスまたは重複を確認してください");
  }
  return {
    get repositories() { return repositories; },
    get retention(): Retention { return days ?? { events: 30, diagnostics: 7 }; },
    get inactivityDays() { return threshold ?? 7; },
    save(next: Repository[], retention = days, inactivityDays = threshold) {
      if (file) {
        databasePath(file, next, false);
        if (text !== read()) throw new RequestError(409, "設定ファイルが変更されました。再起動して読み直してください。");
        const output = JSON.stringify({ repositories: next.map(repo => ({
          path: sourcePaths.get(repo.path) ?? repo.path, name: repo.name, target: repo.target,
          ...(repo.localOnly && { localOnly: true }),
          parents: Object.keys(repo.parents).length ? repo.parents : undefined,
          worktreeParents: Object.keys(repo.worktreeParents).length ? repo.worktreeParents : undefined,
          mappings: repo.mappings.length ? repo.mappings : undefined,
        })), retention, inactivityDays }, null, 2) + "\n";
        const temporary = resolve(base, ".board-" + randomUUID() + ".tmp");
        try {
          writeFileSync(temporary, output, { flag: "wx", mode: 0o600, flush: true });
          if (text !== read()) throw new RequestError(409, "設定ファイルが変更されました。再起動して読み直してください。");
          renameSync(temporary, file);
        } catch (error) {
          if (existsSync(temporary)) unlinkSync(temporary);
          throw error;
        }
        text = output;
      }
      repositories = next;
      days = retention;
      threshold = inactivityDays;
    },
  };
}

export type Settings = ReturnType<typeof settings>;
