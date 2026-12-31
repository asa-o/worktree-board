import { createHash, randomUUID } from "node:crypto";
import { closeSync, existsSync, mkdirSync, openSync, readSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { directory, readFile } from "../activity/files.ts";
import { settings, type Settings } from "../board/settings.ts";
import { copyDatabase } from "../git/copy.ts";
import { databasePath } from "../git/storage.ts";

const digest = z.string().regex(/^[0-9a-f]{64}$/);
const manifest = z.strictObject({ id: z.uuid(), at: z.iso.datetime(), database: digest, config: digest });

function checksum(file: string) {
  const fd = openSync(file, "r");
  try {
    const hash = createHash("sha256");
    const block = Buffer.alloc(65536);
    for (;;) {
      const n = readSync(fd, block);
      if (!n) return hash.digest("hex");
      hash.update(block.subarray(0, n));
    }
  } finally { closeSync(fd); }
}

export interface Backup {
  id: string;
  at: string;
}

// 保存先とファイル名は固定。復旧は検証済みの別名一式を作り、稼働中の DB と受信箱には触れない。
export function backups(file: string, config: Settings) {
  const base = dirname(file);
  const root = join(base, "backups");
  function allocate(dir: string) {
    const path = databasePath(join(dir, "board.sqlite"), config.repositories, true);
    mkdirSync(dir, { mode: 0o700 });
    return path;
  }
  function read(id: string) {
    const dir = directory(join(directory(root), z.uuid().parse(id)));
    const data = manifest.parse(readFile(join(dir, "manifest.json"), 1024));
    if (data.id !== id) throw new Error();
    return { dir, data };
  }
  function list(): Backup[] {
    if (!existsSync(root)) return [];
    return readdirSync(directory(root)).flatMap(id => {
      try { return [{ id, at: read(id).data.at }]; }
      catch { return []; }
    }).sort((a, b) => b.at.localeCompare(a.at));
  }
  function create() {
    if (!existsSync(root)) mkdirSync(root, { mode: 0o700 });
    const id = randomUUID();
    const dir = join(directory(root), id);
    const path = allocate(dir);
    copyDatabase(file, path);
    settings(path + ".json").save(config.repositories, config.retention, config.inactivityDays);
    const data = { id, at: new Date().toISOString(), database: checksum(path), config: checksum(path + ".json") };
    // 最後に目録を書き、途中で失敗した控えは選択肢に出さない。
    writeFileSync(join(dir, "manifest.json"), JSON.stringify(data), { flag: "wx", mode: 0o600, flush: true });
    return { id, dir };
  }
  function restore(id: string) {
    const { dir, data } = read(id);
    const source = databasePath(join(dir, "board.sqlite"), [], true);
    const json = databasePath(source + ".json", [], true);
    if (["-wal", "-shm", "-journal"].some(suffix => existsSync(source + suffix)) ||
        checksum(source) !== data.database || checksum(json) !== data.config) throw new Error();
    const saved = settings(json);
    const dest = join(base, "restored-" + randomUUID());
    const path = allocate(dest);
    copyDatabase(source, path);
    settings(path + ".json").save(saved.repositories, saved.retention, saved.inactivityDays);
    return { dir: dest };
  }
  return { list, create, restore };
}
