import { constants, copyFileSync, existsSync, linkSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { openBoard } from "./database.ts";
import { databasePath } from "./storage.ts";

export function copyDatabase(source: string | undefined, destination: string, sync = false) {
  const open = (file: string) => sync ? new DatabaseSync(file, { readOnly: true }) : openBoard(file, true);
  const from = databasePath(source, [], true);
  const to = databasePath(resolve(destination), [], false);
  const exists = () => ["", "-wal", "-shm", "-journal"].some(suffix => existsSync(to + suffix));
  if (exists() || !existsSync(from)) throw new Error();
  const temp = join(dirname(to), ".board-copy-" + randomUUID() + ".tmp");
  const db = open(from);
  try {
    // WAL を含む一貫したスナップショットだけを取り出し、移行前の版を維持する。
    db.prepare("VACUUM INTO ?").run(temp);
    const copy = open(temp);
    try {
      if (copy.prepare("PRAGMA integrity_check").get()!.integrity_check !== "ok" ||
          copy.prepare("PRAGMA foreign_key_check").get()) throw new Error();
    } finally { copy.close(); }
    // 同一ディレクトリの新しい名前で公開する。競合した場合も上書きしない。
    if (exists()) throw new Error();
    try { linkSync(temp, to); }
    catch (error) {
      if (!["EPERM", "ENOTSUP"].includes((error as NodeJS.ErrnoException).code ?? "")) throw error;
      copyFileSync(temp, to, constants.COPYFILE_EXCL);
    }
  } finally {
    db.close();
    if (existsSync(temp)) unlinkSync(temp);
  }
}
