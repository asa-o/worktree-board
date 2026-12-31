import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { BoardService } from "../board/service.ts";
import { dpapi, hash, identity } from "../cloud/credentials.ts";
import { origin } from "../cloud/origin.ts";
import { transaction } from "../cloud/state.ts";
import { alias, digest, id, unique } from "../cloud-contract/sync.ts";
import { ack, adminInfo, proof, receiptInfo, registration, secret, type RequestInfo } from "../cloud-contract/windows-registration.ts";
import type { Access } from "../cloud-contract/windows.ts";
import { repositoryId } from "../contracts.ts";
import type { Git } from "../git/read.ts";
import { databasePath } from "../git/storage.ts";
import { configured, connection, exportConnection, importConnection, RemoteFailure, type Connection } from "./connection.ts";
import { openOutbox } from "./sharing.ts";
import { sender, type Report } from "./sender.ts";

const choices = z.strictObject({ name: alias, text: z.boolean(), history: z.boolean(),
  projects: z.array(z.strictObject({ project: repositoryId, name: alias })).max(16),
}).refine(v => unique(v.projects.map(s => s.project)));
export const operation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["status", "login", "refresh", "cancel", "finish", "pause", "resume", "discard", "logout"]) }),
  z.strictObject({ action: z.literal("begin"), choices }),
  z.strictObject({ action: z.literal("approve"), ticket: id }),
  z.strictObject({ action: z.literal("export"), folder: z.string().min(1).max(4096) }),
  z.strictObject({ action: z.literal("import"), folder: z.string().min(1).max(4096), code: z.string().regex(/^[a-f0-9]{32}$/) }),
]);
export type Operation = z.infer<typeof operation>;
const profile = z.strictObject({ proof, matchKey: secret, choices,
  mapping: z.array(z.strictObject({ slot: id, stamp: digest })).max(16) });
const saved = z.strictObject({ active: profile.extend({ result: registration, enabled: z.boolean() }).nullable(),
  draft: profile.extend({ summary: receiptInfo }).nullable(), binding: digest });
type Saved = z.infer<typeof saved>;
export type Status = {
  ready: boolean; registered: boolean; enabled: boolean; state: string; busy: boolean; authorized: boolean;
  first: boolean; message: string; pending: RequestInfo[]; draft: z.infer<typeof receiptInfo> | null;
  choices: z.infer<typeof choices> | null; reports: Report[]; transferKey?: string;
};
const empty = (state: string): Status => ({ ready: false, registered: false, enabled: false, state, busy: false,
  authorized: false, first: false, message: "", pending: [], draft: null, choices: null, reports: [] });

export function sharingController(file: string, source: DatabaseSync, service: BoardService, git: Git,
  authorize: (signal: AbortSignal) => Promise<string>, notify: () => void,
  local = process.env.LOCALAPPDATA!, connect = connection) {
  const shutdown = new AbortController();
  let pauseVersion = 0;
  let db: DatabaseSync | undefined;
  let agent: ReturnType<typeof sender> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let savedState: Saved;
  let c: Connection;
  let error = "未設定", busy = false, stopped = false, message = "";
  let auth: { token: string; until: number; info: z.infer<typeof adminInfo> } | undefined;
  let login: AbortController | undefined;
  function save(value: Saved) {
    const blob = dpapi(Buffer.from(JSON.stringify(saved.parse(value))), true);
    transaction(db!, () => {
      db!.prepare("INSERT OR REPLACE INTO enrollment(id,config) VALUES(1,?)").run(blob);
    });
    savedState = value;
  }
  function start() {
    const active = savedState.active;
    if (!active?.enabled) return;
    const { choices: chosen, matchKey, mapping, result, proof } = active;
    if (result.grants.length !== mapping.length || chosen.projects.length !== mapping.length ||
        proof.pc !== result.pc || proof.generation !== result.generation) throw new Error();
    const slots = mapping.map(({ slot, stamp }, i) => {
      const grant = result.grants[i]!;
      if (grant.slot !== slot || grant.boardId !== c.boardId || grant.pc !== proof.pc || grant.generation !== proof.generation)
        throw new Error();
      return { grant, project: chosen.projects[i]!.project, stamp, manual: null };
    });
    const selection = { slots, enabled: true, target: { boardId: c.boardId, pc: proof.pc, generation: proof.generation },
      excluded: [], automatic: [...(chosen.text ? ["text" as const] : []), ...(chosen.history ? ["history" as const] : [])] };
    agent = sender(db!, source, service, git, c.api, { proof, matchKey, revision: result.revision, selection }, notify);
    void agent.tick();
  }
  function pause() {
    agent?.stop(true);
    agent = undefined;
    if (savedState.active?.enabled) save({ ...savedState, active: { ...savedState.active, enabled: false } });
    notify();
  }
  function init() {
    if (!configured(local)) return;
    try {
      error = "接続設定を確認";
      c = connect(local, shutdown.signal);
      const folder = dirname(file);
      databasePath(join(folder, "sharing-v3.sqlite"), [], false);
      db = openOutbox(folder);
      db.exec("CREATE TABLE IF NOT EXISTS enrollment(id INTEGER PRIMARY KEY CHECK(id=1), config BLOB NOT NULL)");
      const blob = db.prepare("SELECT config FROM enrollment WHERE id=1").get()?.config;
      const binding = hash(JSON.stringify([identity(file), c.projectId, c.region, c.boardId]));
      savedState = blob instanceof Uint8Array ? saved.parse(JSON.parse(dpapi(Buffer.from(blob), false).toString())) :
        { active: null, draft: null, binding };
      if (savedState.binding !== binding) throw new Error();
      timer = setInterval(() => { if (auth && auth.until <= Date.now()) auth = undefined; void agent?.tick(); }, 2000);
      start();
    } catch {
      clearInterval(timer);
      db?.close();
      db = undefined;
      error = "接続設定・登録情報を確認";
    }
  }
  function status(): Status {
    if (!db) return empty(error);
    const { active, draft } = savedState;
    if (auth && auth.until <= Date.now()) auth = undefined;
    return { ready: true, registered: !!active, enabled: !!active?.enabled, state: agent?.status() ?? "共有オフ",
      busy, authorized: !!auth, first: auth?.info.first ?? false, pending: auth?.info.pending ?? [],
      draft: draft?.summary ?? null, choices: active?.choices ?? null, message, reports: agent?.reports() ?? [] };
  }
  async function run(op: Operation) {
    if (!db) throw new Error();
    const { active, draft } = savedState;
    if (op.action === "resume" && active) {
      if (!active.enabled) save({ ...savedState, active: { ...active, enabled: true } });
      agent?.stop(false);
      start();
      return;
    }
    if (op.action === "discard") { save({ ...savedState, draft: null }); return; }
    if (op.action === "login" || op.action === "refresh") {
      const controller = new AbortController();
      login = controller;
      const signal = AbortSignal.any([controller.signal, AbortSignal.timeout(300000)]);
      const token = op.action === "login" ? await authorize(signal) : auth?.token;
      if (!token) throw new Error();
      signal.throwIfAborted();
      const info = adminInfo.parse(await c.api({ op: "info", ...(active && !draft && { proof: active.proof }) }, token));
      signal.throwIfAborted();
      auth = { token, info, until: op.action === "login" ? Date.now() + 280000 : auth!.until };
      message = "本人確認済み";
      return;
    }
    if (!auth || auth.until <= Date.now()) throw new Error();
    const { token, info } = auth;
    if (op.action === "approve" && active && info.pending.some(p => p.ticket === op.ticket)) {
      ack.parse(await c.api({ op: "approve", ticket: op.ticket, proof: active.proof }, token));
      info.pending = info.pending.filter(p => p.ticket !== op.ticket);
      message = "承認しました。申請した PC で確定してください。";
      return;
    }
    if (op.action === "begin" && !draft) {
      const input = op.choices;
      if (!active && !input.projects.length) throw new Error();
      const credential = active?.proof ?? { pc: randomUUID(), generation: 1, secret: randomBytes(32).toString("base64url") };
      const slots = [], mapping = [];
      for (const entry of input.projects) {
        const p = service.confirmed().projects.find(v => v.id === entry.project);
        if (!p?.monitoring || p.localOnly) throw new Error();
        const location = await origin(git, p, Buffer.from(info.matchKey, "base64url"), mapping.length + 1);
        const before = active?.mapping[active.choices.projects.findIndex(s => s.project === entry.project)];
        const slot = before?.stamp === location.stamp ? before.slot : randomUUID();
        slots.push({ slot, project: entry.name, match: location.match });
        mapping.push({ slot, stamp: location.stamp });
      }
      const code = info.first ? secret.parse(dpapi(readFileSync(join(c.base, "bootstrap.dpapi")), false).toString()) : undefined;
      const ticket = randomUUID();
      if (stopped) return;
      const summary = receiptInfo.parse(await c.api({ op: "begin", ticket,
        plan: { slots, pc: credential.pc, digest: hash(credential.secret), name: input.name, text: input.text, history: input.history },
        ...(active && { proof: active.proof }), ...(code && { code }) }, token));
      if (stopped || summary.ticket !== ticket) return;
      save({ ...savedState, draft: { choices: input, mapping, proof: credential, matchKey: info.matchKey, summary } });
      return;
    }
    if (op.action === "finish" && draft) {
      const at = pauseVersion;
      pause();
      const result = registration.parse(await c.api({ op: "finish", proof: draft.proof, ticket: draft.summary.ticket }, token));
      if (stopped) return;
      const { summary, ...profile } = draft;
      if (result.grants.length !== profile.mapping.length) throw new Error();
      save({ ...savedState, active: result.grants.length ? { ...profile, result, enabled: at === pauseVersion } : null, draft: null });
      auth = undefined;
      start();
      message = result.grants.length ? "登録を確定しました。" : "登録を解除しました。";
      return;
    }
    throw new Error();
  }
  init();
  return {
    status,
    command(op: Operation): Status {
      if (op.action === "import" && !db && !busy) {
        importConnection(local, op.folder, op.code);
        init();
        notify();
        return status();
      }
      if (op.action === "status" || !db) return status();
      if (op.action === "pause") { pauseVersion++; pause(); return status(); }
      if (op.action === "cancel") { login?.abort(); return status(); }
      if (busy) return status();
      if (op.action === "export") {
        if (!auth || auth.until <= Date.now() || !savedState.active) throw new Error();
        return { ...status(), transferKey: exportConnection(local, op.folder) };
      }
      message = "";
      if (op.action === "logout") { auth = undefined; return status(); }
      busy = true;
      void run(op).catch(e => {
        if (e instanceof RemoteFailure && [401, 428].includes(e.status)) auth = undefined;
        message = e instanceof RemoteFailure && e.status === 409 ? "登録済みの PC で承認してから確定してください。" :
          e instanceof RemoteFailure && e.status === 412 ? "最後の承認元です。解除するには別の PC を先に登録してください。" :
          e instanceof RemoteFailure && [401, 428].includes(e.status) ? "本人確認の期限が切れました。もう一度ログインしてください。" :
          e instanceof RemoteFailure && e.status === 403 ? "本人・PC の許可、申請期限、初回設定を確認してください。" :
          "操作できません。接続、本人確認、初回設定を確認して再試行してください。";
      }).finally(() => { busy = false; login = undefined; if (!stopped) notify(); });
      return status();
    },
    local(grant: Access) {
      if (db && savedState.active && !savedState.active.enabled &&
          savedState.active.result.grants.some(g => g.slot === grant.slot && g.pc === grant.pc &&
            g.boardId === grant.boardId && g.generation === grant.generation && g.epoch === grant.epoch)) return "paused" as const;
      return agent?.local(grant);
    },
    change(ids?: string[]) { agent?.change(ids); },
    close() { stopped = true; shutdown.abort(); login?.abort(); clearInterval(timer); agent?.stop(false); db?.close(); db = undefined; },
  };
}
