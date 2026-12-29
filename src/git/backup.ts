import { constants, copyFileSync, existsSync, linkSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { openBoard } from "./database.ts";
import { databasePath } from "./storage.ts";

function copyDatabase(source: string | undefined, destination: string) {
  const from = databasePath(source, [], true);
  const to = databasePath(resolve(destination), [], false);
  const exists = () => ["", "-wal", "-shm", "-journal"].some(suffix => existsSync(to + suffix));
  if (exists() || !existsSync(from)) throw new Error();
  const temp = join(dirname(to), ".board-copy-" + randomUUID() + ".tmp");
  const db = openBoard(from, true);
  try {
    // WAL を含む一貫したスナップショットだけを取り出し、移行前の版を維持する。
    db.prepare("VACUUM INTO ?").run(temp);
    const copy = openBoard(temp, true);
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

try {
  const { values } = parseArgs({ options: {
    db: { type: "string" }, out: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("控え・別名復旧  npm run backup -- [--db <元のDB>] --out <新規ファイル>");
  } else {
    if (!values.out || values.db === "" || values.db === ":memory:") throw new Error();
    copyDatabase(values.db, values.out);
    console.log("DB の複製と整合性確認が完了しました。登録設定と受信箱は含みません。");
  }
} catch {
  console.error("複製できません。元の DB、新規の出力先、書き込み権限、空き容量を確認してください。");
  process.exitCode = 1;
}
