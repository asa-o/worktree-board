import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, lstatSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { directory, readFile } from "../activity/files.ts";
import { configuredTarget, dpapi } from "../cloud/credentials.ts";
import { id } from "../cloud-contract/sync.ts";
import { production, web } from "../cloud-contract/environment.ts";
import { type RegAction } from "../cloud-contract/windows-registration.ts";
import { databasePath, localPath } from "../git/storage.ts";
import { loginConfig } from "./probe/google.ts";

export class RemoteFailure extends Error {
  status: number;
  constructor(status: number) { super("共有の接続を確認してください"); this.status = status; }
}
export type Api = (action: RegAction, token?: string) => Promise<unknown>;
export const readerTarget = z.strictObject({ v: z.literal(3), projectId: production.shape.projectId, boardId: id });
const portable = readerTarget.extend({
  region: production.shape.region, app: web.pick({ projectId: true, apiKey: true, appId: true }),
  clientId: z.string().regex(/^\d+-[a-zA-Z0-9_-]+\.apps\.googleusercontent\.com$/),
  clientSecret: z.string().min(1).max(1024),
}).refine(v => v.app.projectId === v.projectId && v.app.appId.startsWith("1:" + v.clientId.split("-")[0] + ":web:"));
const baseOf = (local: string) => join(local, "WorktreeBoard", "firebase", "windows");
const transfer = "WorktreeBoard.wtb";
const imported = "connection.dpapi";
export function configured(local: string) {
  return ["reader.json", imported].some(name => existsSync(join(baseOf(local), name)));
}
function readBytes(file: string) {
  const stat = lstatSync(file);
  if (stat.nlink !== 1 || !stat.isFile() || stat.size > 32768) throw new Error();
  return readFileSync(file);
}
function settings(local: string) {
  const base = directory(baseOf(local));
  if (existsSync(join(base, imported))) {
    if (existsSync(join(base, "reader.json"))) throw new Error();
    return portable.parse(JSON.parse(dpapi(readBytes(join(base, imported)), false).toString()));
  }
  const reader = readerTarget.parse(readFile(join(base, "reader.json"), 4096));
  const target = configuredTarget(local);
  if (!target || target.projectId !== reader.projectId) throw new Error();
  return portable.parse({ ...reader, region: target.region, ...loginConfig(local) });
}

// 端末の秘密・初回コード・管理用設定・セッションは持ち出さない。ファイルと照合用の鍵を分ける。
export function exportConnection(local: string, folder: string) {
  if (!localPath(folder)) throw new Error();
  const path = databasePath(join(directory(folder), transfer), [], false);
  const key = randomBytes(16), nonce = randomBytes(12);
  const cipher = createCipheriv("aes-128-gcm", key, nonce);
  const data = Buffer.concat([nonce, cipher.update(JSON.stringify(settings(local))), cipher.final(), cipher.getAuthTag()]);
  writeFileSync(path, data, { flag: "wx", flush: true });
  return key.toString("hex");
}

export function importConnection(local: string, folder: string, code: string) {
  if (!localPath(folder) || configured(local) || !/^[a-f0-9]{32}$/.test(code)) throw new Error();
  const data = readBytes(join(directory(folder), transfer));
  const decipher = createDecipheriv("aes-128-gcm", Buffer.from(code, "hex"), data.subarray(0, 12));
  decipher.setAuthTag(data.subarray(-16));
  const bytes = Buffer.concat([decipher.update(data.subarray(12, -16)), decipher.final()]);
  portable.parse(JSON.parse(bytes.toString()));
  const path = databasePath(join(baseOf(local), imported), [], false);
  writeFileSync(path, dpapi(bytes, true), { flag: "wx", flush: true });
}

export function connection(local: string, signal?: AbortSignal) {
  const config = settings(local);
  const { boardId, projectId, region } = config;
  const url = "https://" + region + "-" + projectId + ".cloudfunctions.net/windowsApi";
  const api: Api = async (action, token) => {
    const timeout = AbortSignal.timeout(20000);
    const res = await fetch(url, { method: "POST", redirect: "error",
      signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
      headers: { "Content-Type": "application/json", ...(token && { Authorization: "Bearer " + token }) },
      body: JSON.stringify({ boardId, action }) });
    if (!res.ok) throw new RemoteFailure(res.status);
    return res.json();
  };
  return { ...config, base: baseOf(local), api };
}
export type Connection = ReturnType<typeof connection>;
