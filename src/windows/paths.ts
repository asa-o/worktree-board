import { join } from "node:path";
import { localPath } from "../git/storage.ts";

export function windowsFile() {
  const base = process.env.LOCALAPPDATA;
  if (!base || !localPath(base)) throw new Error("Windows の保存先を確認できません。");
  return join(base, "net.worktree-board.desktop", "board.sqlite");
}
