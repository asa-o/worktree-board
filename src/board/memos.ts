import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { repositoryId, safeSubject } from "../contracts.ts";
import type { Memo } from "./model.ts";
import { RequestError } from "./settings.ts";

const scope = repositoryId.nullable();
const body = z.string().max(4000).refine(value =>
  value.isWellFormed() && !/[\x00-\x08\x0b\x0c\x0e-\x1f]/.test(value) && safeSubject(value) !== null);
const target = { id: z.uuid(), revision: z.int().positive() };
export const memoCommand = z.discriminatedUnion("action", [
  z.strictObject({ action: z.literal("add"), body }),
  z.strictObject({ action: z.literal("edit"), ...target, body }),
  z.strictObject({ action: z.literal("pin"), ...target, pinned: z.boolean() }),
  z.strictObject({ action: z.literal("move"), ...target, destination: scope }),
  z.strictObject({ action: z.literal("delete"), ...target }),
]);

export function memoStore(db: DatabaseSync, now: () => number) {
  function project(value: string | null) {
    const id = scope.parse(value);
    if (id !== null && !db.prepare("SELECT 1 FROM repositories WHERE id=?").get(id)) {
      throw new RequestError(404, "保存先を確認できません。別の保存先を選んでください。");
    }
    return id;
  }

  function list(source: string | null, limit = -1, offset = 0): Memo[] {
    return db.prepare(`SELECT id, body, pinned, updated_at, revision FROM memos WHERE repo_id IS ?
      ORDER BY pinned DESC, updated_at DESC, rowid DESC LIMIT ? OFFSET ?`).all(project(source), limit, offset).map(row => ({
        id: String(row.id), body: String(row.body), pinned: Boolean(row.pinned),
        updatedAt: String(row.updated_at), revision: Number(row.revision),
      }));
  }

  function change(source: string | null, input: unknown, limit = -1) {
    const id = project(source);
    const data = memoCommand.parse(input);
    const at = new Date(now()).toISOString();
    if (data.action === "add") {
      db.prepare("INSERT INTO memos(id, repo_id, body, updated_at) VALUES(?,?,?,?)").run(randomUUID(), id, data.body, at);
    } else {
      // 他のタブで移動・編集されたメモに、古い一覧からの操作を適用しない。
      const where = " WHERE id=? AND repo_id IS ? AND revision=?";
      const key = [data.id, id, data.revision];
      const update = (columns: string, ...args: (string | number | null)[]) =>
        db.prepare("UPDATE memos SET revision=revision+1, " + columns + where).run(...args, ...key);
      const result = data.action === "edit" ? update("body=?, updated_at=?", data.body, at) :
        data.action === "pin" ? update("pinned=?", Number(data.pinned)) :
        data.action === "move" ? update("repo_id=?, updated_at=?", project(data.destination), at) :
        db.prepare("DELETE FROM memos" + where).run(...key);
      if (!result.changes) throw new RequestError(409, "メモが変更または削除されています。メモを開き直してください。");
    }
    return list(id, limit);
  }

  return { list, change };
}
