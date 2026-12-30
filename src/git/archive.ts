import { createHash } from "node:crypto";
import { lstatSync } from "node:fs";
import { join } from "node:path";
import { setImmediate } from "node:timers/promises";
import { disableLfs } from "./inspect.ts";
import type { Changes } from "./model.ts";
import { read, type Git } from "./read.ts";

// 保管と取り消しのときだけ、変更件数が同じままの編集も照合する。
// ファイルの本文を読まず、名前・属性と index の照合値だけを残す。
export async function archiveDigest(git: Git, path: string, changes: Changes | null) {
  if (!changes || (!changes.tracked && !changes.untracked)) return null;
  const index = await read(git, path, "ls-files", "--stage", "-z");
  const files = await read(git, path, ...disableLfs, "ls-files", "--modified", "--others", "--exclude-standard", "-z");
  const digest = createHash("sha256").update(index);
  let count = 0;
  for (const name of files.split("\0")) {
    if (!name) continue;
    if (++count % 250 === 0) await setImmediate();
    const info = lstatSync(join(path, name), { bigint: true, throwIfNoEntry: false });
    if (info && !info.isFile() && !info.isSymbolicLink()) return null;
    digest.update(JSON.stringify([name, info && [info.ino, info.mode, info.size, info.mtimeNs, info.ctimeNs].map(String)]));
  }
  return digest.digest("hex");
}
