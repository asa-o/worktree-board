import { closeSync, existsSync, lstatSync, openSync, readFileSync, readdirSync, rmdirSync, unlinkSync } from "node:fs";
import { basename, dirname, join } from "node:path";

// 更新時のファイル一覧だけを対象にする。初回導入分は Uninstall.exe が解除に使うため残す。
const owned = /^(?:node\.exe|NODE-LICENSE|[\w-]+\.mjs|dist\\index\.html|dist\\assets\\[\w.-]+\.(?:js|css))$/;
export function planVersionCleanup(active: string, uninstall = false) {
  const pending: { dir: string; files: string[]; subdirs: string[]; list: string }[] = [];
  const versions = dirname(active);
  if (!/^1\.0\.[1-9]\d{0,4}$/.test(basename(active)) || !lstatSync(versions).isDirectory()) throw new Error();
  for (const tag of readdirSync(versions)) {
    if (!/^1\.0\.[1-9]\d{0,4}$/.test(tag) || tag === basename(active) ||
        !uninstall && Number(tag.slice(4)) >= Number(basename(active).slice(4))) continue;
    const dir = join(versions, tag);
    const list = join(dir, "owned.json");
    if (!lstatSync(dir).isDirectory() || !existsSync(list)) continue;
    const info = lstatSync(list);
    if (!info.isFile() || info.size > 65536) continue;
    const files: unknown = JSON.parse(readFileSync(list, "utf8"));
    if (!Array.isArray(files) || !files.includes("node.exe") ||
        files.some(name => typeof name !== "string" || !owned.test(name))) continue;
    const subdirs = [join(dir, "dist"), join(dir, "dist/assets")];
    if (subdirs.some(path => existsSync(path) && !lstatSync(path).isDirectory())) continue;
    // 連携プロセスがこの版を使用中なら整理を次回に延ばす。
    const node = join(dir, "node.exe");
    if (existsSync(node)) {
      if (!lstatSync(node).isFile()) continue;
      closeSync(openSync(node, "r+"));
    }
    pending.push({ dir, files, subdirs, list });
  }
  // 解除時には全版の使用状況と設定の解除を確認してから実行する。
  return () => {
    for (const { dir, files, subdirs, list } of pending) {
      for (const file of files) {
        const path = join(dir, file);
        if (lstatSync(path, { throwIfNoEntry: false })?.isFile()) unlinkSync(path);
      }
      unlinkSync(list);
      for (const path of [...subdirs.reverse(), dir]) {
        if (existsSync(path) && !readdirSync(path).length) rmdirSync(path);
      }
    }
  };
}
