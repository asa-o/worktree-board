import { randomUUID } from "node:crypto";
import { constants, copyFileSync, existsSync, lstatSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { configuredTarget, credentials, hash, identity, paths } from "../cloud/credentials.ts";
import { boardTarget } from "../cloud-contract/environment.ts";
import { lockWriter, openBoard } from "../git/database.ts";
import { copyDatabase } from "../git/snapshot.ts";
import { databasePath, localPath } from "../git/storage.ts";
import { inspectLinks, legacyLinks, replaceLinks, location, type Folders, type Location } from "./legacy.ts";
import { settings } from "./settings.ts";

function profile(local: string) {
  if (!localPath(local)) throw new Error();
  return databasePath(join(local, "WorktreeBoard/resident-location.json"), [], true);
}

// 既存の DB をコピー先や同名ファイルで代用しない。資格と同じ実体を要求する。
const stored = z.strictObject({ options: location, fileId: z.string().min(1), real: z.string().min(1) });
function reference(options: Location) {
  const file = databasePath(options.file, [], true);
  if (options.config && !existsSync(options.config)) throw new Error();
  return { options, fileId: identity(file), real: realpathSync.native(file) };
}

export function savedLocation(local: string) {
  const path = profile(local);
  if (!existsSync(path)) return;
  const current = stored.parse(JSON.parse(readFileSync(path, "utf8")));
  const expected = reference(current.options);
  if (current.real !== expected.real || current.fileId !== expected.fileId) throw new Error();
  return expected.options;
}

function verifyTarget(local: string, bundled: unknown) {
  const target = boardTarget.parse(bundled);
  const current = configuredTarget(local);
  if (current && (current.projectId !== target.projectId || current.region !== target.region ||
      current.boardDomain && current.boardDomain !== target.boardDomain)) throw new Error();
}

function checkSharing(local: string, file: string, bundled: unknown) {
  verifyTarget(local, bundled);
  const state = join(local, "WorktreeBoard/firebase/state", hash(realpathSync.native(file).toLowerCase()));
  const sender = join(state, "sender.dpapi");
  const sync = join(state, "sync.sqlite");
  if (!existsSync(sender) && !existsSync(sync)) return;
  const info = paths(file, local);
  const key = credentials(state, info.target, info.fileId, false);
  if (!key || key.created) throw new Error();
  using db = new DatabaseSync(sync, { readOnly: true });
  if (db.prepare("SELECT device FROM sender").get()?.device !== key.deviceId ||
      db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok") throw new Error();
  return { sync, sender: identity(sender), fileId: identity(sync), device: key.deviceId };
}

export function inspectLocation(options: Location, local: string, bundled: unknown) {
  const ref = reference(options);
  databasePath(options.file, settings(options.config ?? options.file + ".json").repositories, true);
  using db = openBoard(options.file, true);
  if (db.prepare("PRAGMA integrity_check").get()?.integrity_check !== "ok" ||
      db.prepare("PRAGMA foreign_key_check").get()) throw new Error();
  const config = options.config ?? options.file + ".json";
  const inbox = options.file + ".hooks";
  if (existsSync(inbox) && !lstatSync(inbox).isDirectory()) throw new Error();
  return { ref, sharing: checkSharing(local, options.file, bundled),
    config: existsSync(config) ? hash(readFileSync(config, "utf8")) : null,
    inbox: existsSync(inbox) ? identity(inbox) : null };
}

// 控えは復旧の判断材料。移行後の起動先や送信資格の複製に使わない。
export function migration(local: string, bundled: unknown, folders?: Folders, manual?: Location) {
  if (savedLocation(local)) throw new Error();
  const links = inspectLinks(folders);
  const standard = join(local, "WorktreeBoard/board.sqlite");
  const options = location.parse(manual ?? links.options ?? { file: standard, port: 47831 });
  if (manual && links.options && JSON.stringify(options) !== JSON.stringify(links.options)) throw new Error();
  if (!existsSync(options.file) && !manual && !links.options) return;
  const before = inspectLocation(options, local, bundled);
  const config = options.config ?? options.file + ".json";
  return {
    options, desktop: links.desktop, logon: links.logon, shared: !!before.sharing,
    apply(exe: string) {
      using writer = lockWriter(options.file);
      const verify = () => {
        if (existsSync(profile(local)) || JSON.stringify(inspectLinks(folders)) !== JSON.stringify(links) ||
            JSON.stringify(inspectLocation(options, local, bundled)) !== JSON.stringify(before)) throw new Error();
      };
      verify();
      const dir = join(local, "WorktreeBoard", "before-migration-" + randomUUID());
      databasePath(join(dir, "board.sqlite"), [], false);
      copyDatabase(options.file, join(dir, "board.sqlite"));
      if (before.sharing) copyDatabase(before.sharing.sync, join(dir, "sync.sqlite"), true);
      if (before.config) copyFileSync(config, join(dir, "settings.json"), constants.COPYFILE_EXCL);
      verify();
      replaceLinks(links, dir, exe, () => {
        writeFileSync(profile(local), JSON.stringify(before.ref), { flag: "wx", flush: true, mode: 0o600 });
      });
      return dir;
    },
  };
}
// 新規の選択も確認後にだけ確定する。既存データが現れたら最初からやり直す。
export function newLocation(local: string, bundled: unknown, folders?: Folders) {
  const file = join(local, "WorktreeBoard/board.sqlite");
  const options: Location = { file, port: 47831 };
  const check = () => {
    if (existsSync(profile(local)) || legacyLinks(folders).options ||
        ["", "-wal", "-shm", "-journal", ".json", ".hooks"].some(suffix => existsSync(file + suffix))) throw new Error();
    verifyTarget(local, bundled);
  };
  check();
  return { options, apply() {
    using writer = lockWriter(file);
    check();
    writeFileSync(databasePath(file, [], false), "", { flag: "wx", mode: 0o600 });
    using db = openBoard(file);
    writeFileSync(profile(local), JSON.stringify(reference(options)), { flag: "wx", flush: true, mode: 0o600 });
  } };
}
