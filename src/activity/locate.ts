import { lstatSync, readFileSync, statSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { canonical, identityOf } from "../git/inspect.ts";
import { localPath } from "../git/storage.ts";
import { read, reader } from "../git/read.ts";
import { pendingId, type Catalog } from "./files.ts";

function pointer(file: string, prefix = "") {
  const stat = lstatSync(file);
  if (!stat.isFile() || stat.size > 8192) throw new Error();
  const text = readFileSync(file, "utf8").trimEnd();
  if (!text.startsWith(prefix)) throw new Error();
  return canonical(resolve(dirname(file), text.slice(prefix.length)));
}

// 実体パスを上にたどり、最初の Git 境界で止まる。登録先と似た名前、入れ子や別世代には引き継がない。
export async function locate(catalog: Catalog, cwd: string, allowFile = false) {
  if (!localPath(cwd) || !catalog.repos.length) return;
  let root = canonical(cwd);
  if (!localPath(root)) return;
  const stat = statSync(root);
  if (allowFile && stat.isFile()) root = dirname(root);
  else if (!stat.isDirectory()) return;
  while (true) {
    const marker = join(root, ".git");
    const info = lstatSync(marker, { throwIfNoEntry: false });
    if (info) {
      if (!info.isFile() && !info.isDirectory()) return;
      const admin = info.isFile() ? pointer(marker, "gitdir: ") : canonical(marker);
      const repo = catalog.repos.find(r => r.common === admin || join(r.common, "worktrees") === dirname(admin));
      if (!repo) return;
      if (admin !== repo.common && (pointer(join(admin, "gitdir")) !== marker ||
        pointer(join(admin, "commondir")) !== repo.common)) return;
      const identity = identityOf(admin);
      const tree = repo.trees.find(t => t.admin === admin && t.identity === identity && t.path === root);
      if (tree) return { worktreeId: tree.id };
      // 共有ディレクトリを指すだけの外部の .git ファイルをメインの作業場所に対応付けない。
      if (admin === repo.common) return;

      // 新設・移動直後は共通管理先を再検証し、再走査で照合できる仮名だけを渡す。
      const dirs = (await read(reader(450), root, "rev-parse", "--path-format=absolute",
        "--git-common-dir", "--absolute-git-dir", "--show-toplevel")).trimEnd().split("\n");
      if (dirs.length !== 3 || canonical(dirs[0]!) !== repo.common || canonical(dirs[1]!) !== admin ||
          canonical(dirs[2]!) !== root || identityOf(admin) !== identity) return;
      return { worktreeId: pendingId(catalog.salt, admin, identity), pendingRepository: repo.id };
    }
    if (dirname(root) === root || (lstatSync(join(root, "HEAD"), { throwIfNoEntry: false }) &&
        lstatSync(join(root, "objects"), { throwIfNoEntry: false }))) return;
    root = dirname(root);
  }
}
