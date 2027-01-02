import { join, relative, sep } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { RepositoryId } from "../contracts.ts";
import { identityOf } from "../git/inspect.ts";
import { oid } from "../git/model.ts";
import { read, type Git } from "../git/read.ts";
import { RequestError } from "./settings.ts";

export class MoveConflict extends RequestError {
  constructor() {
    super(409, "移動前と同じリポジトリか確認できません。移動先のフォルダと Git 履歴を確認してください。");
  }
}

// 明示的に移動先を指定したときだけ現在の管理先を付け替える。過去の観測は編集しない。
export async function prepareMove(db: DatabaseSync, git: Git, id: RepositoryId,
  { path, common }: { path: string; common: string }) {
  const old = db.prepare("SELECT common_dir FROM repositories WHERE id=?").get(id);
  if (!old) return; // 初回の走査前で、まだ引き継ぐ登録がない。
  const previous = String(old.common_dir);
  const setPath = () => {
    db.prepare("UPDATE repositories SET path=?, common_dir=? WHERE id=?").run(path, common, id);
  };
  if (previous === common) return setPath;
  if (db.prepare("SELECT 1 FROM repositories WHERE common_dir=?").get(common)) {
    throw new RequestError(409, "移動先には別のプロジェクトの履歴があります。登録先を確認してください。");
  }

  const active = db.prepare(`SELECT id,admin_dir,identity FROM worktrees
    WHERE repo_id=? AND ended_at IS NULL AND missing_since IS NULL`).all(id);
  const main = active.find(row => row.admin_dir === previous);
  const identity = identityOf(common);
  if (main?.identity !== identity) {
    // ドライブ間の移動では管理フォルダの識別情報が変わる。最後に確認したコミットを照合する。
    const last = db.prepare(`SELECT json_extract(payload,'$.head') AS head FROM observations
      WHERE worktree_id=? AND json_extract(payload,'$.presence')='registered' ORDER BY id DESC LIMIT 1`).get(main?.id ?? null);
    try {
      const head = oid.parse(last?.head);
      await read(git, path, "cat-file", "-e", head + "^{commit}");
    } catch {
      throw new MoveConflict();
    }
  }
  return () => {
    setPath();
    const update = db.prepare("UPDATE worktrees SET admin_dir=?, identity=? WHERE id=?");
    for (const row of active) {
      if (row === main) {
        update.run(common, identity, row.id!);
        continue;
      }
      // 追加の作業場所は管理フォルダの実体が同じ場合だけ引き継ぐ。
      const suffix = relative(previous, String(row.admin_dir));
      if (!suffix.startsWith("worktrees" + sep)) continue;
      const admin = join(common, suffix);
      let moved: string;
      try { moved = identityOf(admin); } catch { continue; }
      if (moved === row.identity) update.run(admin, moved, row.id!);
    }
  };
}
