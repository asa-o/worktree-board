import { dpapi, hash, identity } from "../protected.ts";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { id } from "../cloud-contract/sync.ts";
import { production, savedTarget, type Target } from "../cloud-contract/environment.ts";
import { databasePath } from "../git/storage.ts";

export { dpapi, hash, identity };
const schema = z.strictObject({
  deviceId: id, secret: z.string().regex(/^[\w-]{43}$/), target: production, fileId: z.string(),
});
export type Credentials = z.infer<typeof schema>;

export function configuredTarget(local = process.env.LOCALAPPDATA) {
  if (!local) return;
  const path = join(local, "WorktreeBoard/firebase/production/firebase-target.json");
  if (!existsSync(path)) return;
  return savedTarget.parse(JSON.parse(readFileSync(path, "utf8").replace(/^\uFEFF/, "")));
}

export function paths(file: string, local = process.env.LOCALAPPDATA) {
  if (file === ":memory:" || !local) throw new Error("共有には永続 DB が必要です");
  const state = join(local, "WorktreeBoard/firebase/state", hash(realpathSync.native(file).toLowerCase()));
  const target = configuredTarget(local);
  if (!target) throw new Error("接続先がありません");
  // 送信資格は従来どおりプロジェクトとリージョンに結び付ける。画面の URL は保存しない。
  return { state, target: { projectId: target.projectId, region: target.region }, fileId: identity(file) };
}

export function credentials(state: string, target: Target, fileId: string, create: boolean) {
  const file = join(state, "sender.dpapi");
  const sync = join(state, "sync.sqlite");
  if (!existsSync(file) && !existsSync(sync) && !create) return;
  databasePath(file, [], false);
  databasePath(sync, [], false);
  if (!existsSync(file) && !existsSync(sync) && create) {
    const value = { deviceId: randomUUID(), secret: randomBytes(32).toString("base64url"), target, fileId };
    writeFileSync(file, dpapi(Buffer.from(JSON.stringify(value)), true), { flag: "wx" });
    return { ...value, created: true };
  }
  if (!existsSync(sync)) throw new Error("共有状態がありません");
  const value = schema.parse(JSON.parse(dpapi(readFileSync(file), false).toString()));
  if (fileId !== value.fileId || target.projectId !== value.target.projectId || target.region !== value.target.region) {
    throw new Error("接続先または元の DB が異なります");
  }
  return { ...value, created: false };
}
