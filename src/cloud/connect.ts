import type { DatabaseSync } from "node:sqlite";
import { randomUUID } from "node:crypto";
import { z } from "zod";
import { connected, invitation } from "../cloud-contract/connect.ts";
import { endpoint } from "../cloud-contract/environment.ts";
import { id } from "../cloud-contract/sync.ts";
import { RequestError } from "../board/settings.ts";
import { dpapi, hash, identity, type Credentials } from "./credentials.ts";

const command = z.discriminatedUnion("kind", [
  z.strictObject({ kind: z.literal("invite") }),
  z.strictObject({ kind: z.literal("complete"), ticket: id }),
  z.strictObject({ kind: z.literal("prove"), ticket: id }),
]);
export function automatic(db: DatabaseSync) {
  return db.prepare("SELECT enabled, paused, pending FROM automatic").get()!;
}
export function matchKey(db: DatabaseSync) {
  const data = db.prepare("SELECT protected FROM automatic").get()!;
  return dpapi(Buffer.from(data.protected as Uint8Array), false);
}
export function connection(db: DatabaseSync, file: string, key: Credentials, changed: () => void, send = fetch) {
  let closed = false;
  let running = false;
  const controller = new AbortController();
  async function post(path: string, value: object) {
    const response = await send(endpoint(key.target, "ingest").replace(/v1\/$/, "v2/") + path, {
      method: "POST", redirect: "error", signal: AbortSignal.any([controller.signal, AbortSignal.timeout(10000)]),
      headers: { Authorization: "Bearer " + key.secret, "Content-Type": "application/json" },
      body: JSON.stringify(value),
    });
    if (!response.ok) throw new RequestError(response.status, response.status === 409 ? "PC の上限か登録済みです。" :
      response.status === 410 ? "承認の期限切れです。" : "本人確認と PC の登録状態を確認してください。");
    return response.json();
  }
  let retry: NodeJS.Timeout | undefined;
  function schedule(ticket: string) {
    clearTimeout(retry);
    retry = setTimeout(() => {
      if (!closed) void run({ kind: "complete", ticket }).catch(() => {});
    }, 15000);
  }
  const saved = db.prepare("SELECT ticket FROM completion").get();
  if (saved) schedule(String(saved.ticket));
  async function run(input: unknown) {
    if (closed || running || identity(file) !== key.fileId) throw new RequestError(409, "接続処理または元の DB を確認してください。");
    const act = command.parse(input);
    const state = automatic(db);
    if (act.kind === "prove" && state.enabled) return post("prove", { deviceId: key.deviceId, ticket: act.ticket });
    if (state.enabled) throw new RequestError(409, "接続済みです。");
    const pending = state.pending ? invitation.parse(JSON.parse(String(state.pending))) : undefined;
    if (act.kind === "invite") {
      if (pending && (pending.expires > Date.now() || db.prepare("SELECT 1 FROM completion").get())) return pending;
      const value = invitation.parse({ ticket: randomUUID(), digest: hash(key.secret), deviceId: key.deviceId,
        expires: Date.now() + 300000, scope: "standard-v1" });
      db.prepare("UPDATE automatic SET pending=?").run(JSON.stringify(value));
      return value;
    }
    if (act.kind !== "complete" || !pending || pending.ticket !== act.ticket) throw new RequestError(403, "承認が必要です。");
    db.prepare("INSERT OR IGNORE INTO completion VALUES(?)").run(pending.ticket);
    running = true;
    try {
      const result = connected.parse(await post("connect", pending));
      if (closed || identity(file) !== key.fileId) throw new Error();
      const secret = dpapi(Buffer.from(result.matchKey, "base64url"), true);
      db.prepare("UPDATE automatic SET enabled=1, protected=?, pending=NULL, paused=EXISTS(SELECT 1 FROM binding WHERE status='paused')").run(secret);
      db.exec("DELETE FROM completion");
      clearTimeout(retry);
      changed();
      return { ok: true };
    } catch (e) {
      if (!closed) {
        if (e instanceof RequestError && [400, 401, 403, 409, 410].includes(e.status)) db.exec("DELETE FROM completion");
        else schedule(pending.ticket);
      }
      throw e;
    } finally { running = false; }
  }
  return { run, busy: () => running, close() { closed = true; clearTimeout(retry); controller.abort(); } };
}
