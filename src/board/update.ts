import { randomUUID } from "node:crypto";
import { constants, copyFileSync, readFileSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { hash } from "../cloud/credentials.ts";
import { boardVersion } from "../git/database.ts";
import { copyDatabase } from "../git/snapshot.ts";
import { databasePath } from "../git/storage.ts";
import { inspectLocation, savedLocation } from "./migration.ts";

function inspect(local: string, target: unknown, file: string) {
  const options = savedLocation(local);
  if (!options || options.file !== file) throw new Error();
  const data = inspectLocation(options, local, target);
  const sync = data.sharing?.sync;
  const schema = (file: string) => {
    using db = new DatabaseSync(file, { readOnly: true });
    return db.prepare("PRAGMA user_version").get()!.user_version;
  };
  // 今回の2版では形式変更を認めない。未対応の DB を開いて移行する前に止める。
  if (schema(file) !== boardVersion || sync && schema(sync) !== 1) throw new Error();
  return { sync, settings: options.config ?? file + ".json", config: data.config,
    fingerprint: hash(JSON.stringify(data)), board: boardVersion, sender: sync ? 1 : null };
}

function folder(local: string, id: string) {
  if (!/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/.test(id)) throw new Error();
  return join(local, "WorktreeBoard", "before-update-" + id);
}

// 呼び出し側が書き込みロックを保持し、監視・通信・画面操作を止めた区間だけで実行。
export function checkpoint(local: string, target: unknown, file: string) {
  const id = randomUUID(), dir = folder(local, id);
  const before = inspect(local, target, file);
  const space = statfsSync(local);
  const size = (name: string) => statSync(name, { throwIfNoEntry: false })?.size ?? 0;
  const required = [file, ...(before.sync ? [before.sync] : [])]
    .reduce((n, name) => n + size(name) + size(name + "-wal"), 64 * 1024 ** 2 + size(before.settings));
  if (space.bavail * space.bsize < required) throw new Error();
  databasePath(join(dir, "board.sqlite"), [], false);
  copyDatabase(file, join(dir, "board.sqlite"));
  if (before.sync) copyDatabase(before.sync, join(dir, "sync.sqlite"), true);
  if (before.config) copyFileSync(before.settings, join(dir, "settings.json"), constants.COPYFILE_EXCL);
  const { fingerprint, board, sender } = before;
  if (inspect(local, target, file).fingerprint !== fingerprint) throw new Error();
  writeFileSync(join(dir, "check.json"), JSON.stringify({ fingerprint, board, sender }),
    { flag: "wx", mode: 0o600, flush: true });
  return id;
}

export function validateCheckpoint(local: string, target: unknown, file: string, id: string) {
  const { fingerprint, board, sender } = inspect(local, target, file);
  const path = databasePath(join(folder(local, id), "check.json"), [], true);
  if (readFileSync(path, "utf8") !== JSON.stringify({ fingerprint, board, sender })) throw new Error();
}
