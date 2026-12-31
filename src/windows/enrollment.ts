import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { isDeepStrictEqual } from "node:util";
import { z } from "zod";
import type { BoardService } from "../board/service.ts";
import { dpapi, hash, identity } from "../cloud/credentials.ts";
import { origin } from "../cloud/origin.ts";
import { transaction } from "../cloud/state.ts";
import { alias, digest, id, unique } from "../cloud-contract/sync.ts";
import { ack, adminInfo, proof, receiptInfo, registration, secret, type Links, type Proof, type RequestInfo } from "../cloud-contract/windows-registration.ts";
import { viewerEmail } from "../cloud-contract/viewers.ts";
import type { Access } from "../cloud-contract/windows.ts";
import { repositoryId } from "../contracts.ts";
import type { Git } from "../git/read.ts";
import { databasePath } from "../git/storage.ts";
import { configured, connection, exportConnection, importConnection, RemoteFailure, type Connection } from "./connection.ts";
import { openOutbox, pause } from "./sharing.ts";
import { sender, type Report } from "./sender.ts";

const choices = z.strictObject({ name: alias, text: z.boolean(), history: z.boolean(),
  projects: z.array(z.strictObject({ project: repositoryId, name: alias })).max(16),
}).refine(v => unique(v.projects.map(s => s.project)));
type Choices = z.infer<typeof choices>;
export const operation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["status", "login", "refresh", "cancel", "finish", "pause", "resume", "discard", "logout", "remove"]) }),
  z.strictObject({ action: z.literal("save"), choices }),
  z.strictObject({ action: z.literal("approve"), ticket: id }),
  z.strictObject({ action: z.literal("invite"), email: viewerEmail }),
  z.strictObject({ action: z.literal("unlink"), id, pc: id.nullable() }),
  z.strictObject({ action: z.literal("export"), folder: z.string().min(1).max(4096) }),
  z.strictObject({ action: z.literal("import"), folder: z.string().min(1).max(4096), code: z.string().regex(/^[a-f0-9]{32}$/) }),
]);
export type Operation = z.infer<typeof operation>;
const profile = z.strictObject({ proof, matchKey: secret, choices,
  mapping: z.array(z.strictObject({ slot: id, stamp: digest })).max(16) });
const saved = z.strictObject({
  // 旧版の enabled は読み込みだけ許し、起動時に必ずオフにする。
  active: profile.extend({ result: registration, enabled: z.boolean().optional() }).nullable(),
  draft: profile.extend({ matchKey: secret.nullable(), summary: receiptInfo, purpose: z.enum(["device", "scope", "remove"]).optional() }).nullable(),
  binding: digest, preferences: choices.optional(), excluded: z.array(repositoryId).optional(),
  removed: z.boolean().optional(),
});
type Saved = z.infer<typeof saved>;
export type LocalDevice = {
  pc: string; generation: number; name: string; projects: { slot: string; project: string }[];
};
export type Status = {
  ready: boolean; registered: boolean; enabled: boolean; state: string; busy: boolean; authorized: boolean;
  first: boolean; message: string; pending: RequestInfo[]; draft: z.infer<typeof receiptInfo> | null;
  choices: Choices | null; reports: Report[]; transferKey?: string; signingIn?: boolean; limit?: boolean;
  deviceName?: string;
  links?: Links;
  remoteEmail?: string;
  purpose?: "device" | "scope" | "remove";
};
const empty = (state: string): Status => ({ ready: false, registered: false, enabled: false, state, busy: false,
  authorized: false, first: false, message: "", pending: [], draft: null, choices: null, reports: [] });

export function windowsDeviceName() {
  try {
    return alias.safeParse(os.hostname().trim()).data;
  } catch {
    return undefined;
  }
}

export function sharingController(file: string, source: DatabaseSync, service: BoardService, git: Git,
  authorize: (signal: AbortSignal, interactive: boolean) => Promise<string | undefined>, notify: () => void,
  local = process.env.LOCALAPPDATA!, connect = connection, logout: () => Promise<void> = async () => {}) {
  const shutdown = new AbortController();
  const deviceName = windowsDeviceName();
  let db: DatabaseSync | undefined;
  let agent: ReturnType<typeof sender> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  let savedState: Saved;
  let c: Connection;
  let error = "未設定", busy = false, stopped = false, message = "", enabled = false;
  let info: z.infer<typeof adminInfo> | undefined;
  let login: AbortController | undefined;
  let nextPoll = 0, nextSync = 0, session = 0, pauseVersion = 0;
  const eligible = () => service.confirmed().projects.filter(p => p.monitoring && !p.localOnly);
  function selected() {
    const pref = savedState.preferences ?? savedState.active?.choices;
    if (!pref) return null;
    const projects = eligible().filter(p => !savedState.excluded?.includes(p.id)).map((p, i) => ({
      project: p.id, name: pref.projects.find(s => s.project === p.id)?.name ??
        alias.safeParse(p.name).data ?? "プロジェクト " + (i + 1),
    }));
    return { ...pref, projects };
  }
  function save(value: Saved) {
    const blob = dpapi(Buffer.from(JSON.stringify(saved.parse(value))), true);
    transaction(db!, () => {
      db!.prepare("INSERT OR REPLACE INTO enrollment(id,config) VALUES(1,?)").run(blob);
    });
    savedState = value;
  }
  function stopSending() {
    pauseVersion++;
    enabled = false;
    agent?.stop(true);
    agent = undefined;
    notify();
  }
  function start() {
    const active = savedState.active;
    if (!enabled || !active || agent || !active.mapping.length) return;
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
  function status(): Status {
    if (!db) return empty(error);
    const { active, draft } = savedState;
    const value = selected();
    return { ready: true, registered: !!active, enabled, state: agent?.status() ??
      (enabled ? active?.mapping.length ? "共有準備中" : "共有オン・対象なし" : active ? "共有オフ" : draft ? "承認待ち" : "未登録"),
      busy, signingIn: !!login, authorized: !!info, first: info?.first ?? false, pending: info?.pending ?? [],
      ...(info?.links && { links: info.links }), ...(info?.remoteEmail && { remoteEmail: info.remoteEmail }),
      draft: draft?.summary ?? null, ...(draft?.purpose && { purpose: draft.purpose }),
      choices: value, ...(deviceName && { deviceName }), limit: (value?.projects.length ?? 0) > 16,
      message, reports: agent?.reports() ?? [] };
  }
  async function getInfo(token: string, proof?: Proof) {
    const request = { op: "info" as const, ...(proof && { proof }) };
    try { return adminInfo.parse(await c.api({ ...request, accounts: true }, token)); }
    catch (error) {
      // 先にアプリだけを更新した場合は、従来の所有者用の操作を維持する。
      if (!(error instanceof RemoteFailure) || error.status !== 400) throw error;
      return adminInfo.parse(await c.api(request, token));
    }
  }
  async function begin(input: Choices, token: string, purpose: "device" | "scope" | "remove", explicit = false) {
    const { active, draft } = savedState;
    if (!info || draft || (purpose === "device") === !!active) throw new Error();
    const credential = active?.proof ?? { pc: randomUUID(), generation: 1, secret: randomBytes(32).toString("base64url") };
    const matchKey = info.matchKey;
    const slots = [], mapping = [];
    for (const entry of input.projects) {
      const p = eligible().find(v => v.id === entry.project);
      if (!p || !matchKey) throw new Error();
      const location = await origin(git, p, Buffer.from(matchKey, "base64url"), mapping.length + 1);
      const before = active?.mapping[active.choices.projects.findIndex(s => s.project === entry.project)];
      if (before && before.stamp !== location.stamp && !explicit) throw new RemoteFailure(422);
      const slot = before?.stamp === location.stamp ? before.slot : randomUUID();
      slots.push({ slot, project: entry.name, match: location.match });
      mapping.push({ slot, stamp: location.stamp });
    }
    if (stopped || !info || purpose === "scope" && (!enabled || !isDeepStrictEqual(input, selected()))) return;
    const code = info.first ? secret.parse(dpapi(readFileSync(join(c.base, "bootstrap.dpapi")), false).toString()) : undefined;
    const ticket = randomUUID();
    const summary = receiptInfo.parse(await c.api({ op: "begin", ticket, keepDevice: purpose !== "remove",
      plan: { slots, pc: credential.pc, digest: hash(credential.secret), name: input.name, text: input.text, history: input.history },
      ...(active && { proof: active.proof }), ...(code && { code }) }, token));
    if (stopped || summary.ticket !== ticket) return;
    save({ ...savedState, draft: { purpose, choices: input, mapping, proof: credential, matchKey, summary } });
  }
  async function finish(token: string) {
    const { draft } = savedState;
    if (!draft || !info) throw new Error();
    const result = registration.parse(await c.api({ op: "finish", proof: draft.proof, ticket: draft.summary.ticket }, token));
    if (stopped) return;
    const { summary, purpose, ...profile } = draft;
    if (result.grants.length !== profile.mapping.length || result.pc !== profile.proof.pc) throw new Error();
    const removed = purpose === "remove" || !purpose && !result.grants.length;
    if (purpose === "device") {
      // 別アカウントには端末の確定後、証明を提示して初めて照合用の値を渡す。
      const epoch = session;
      const updated = await getInfo(token, draft.proof);
      if (stopped || !info || session !== epoch) return;
      info = updated;
    }
    const active = removed ? null : { ...profile, matchKey: secret.parse(profile.matchKey ?? info?.matchKey), result };
    save({ ...savedState, active, draft: null, removed, preferences: savedState.preferences ?? profile.choices });
    if (info) info.first = false;
    if (removed && info?.remoteEmail) { forget(); await logout(); }
    message = removed ? "端末登録を解除しました。" : purpose === "scope" ? "共有設定を反映しました。" : "端末登録が完了しました。";
  }
  async function sync(token: string, explicit = false) {
    if (!enabled || !savedState.active) return;
    if (savedState.draft?.purpose === "scope") await finish(token);
    if (!enabled || stopped || savedState.draft) return;
    const input = selected()!;
    if (input.projects.length > 16) throw new RemoteFailure(429);
    if (explicit || !isDeepStrictEqual(input, savedState.active.choices)) {
      agent?.stop(true);
      agent = undefined;
      await begin(input, token, "scope", explicit);
      if (stopped || !enabled || !savedState.draft) return;
      await finish(token);
    }
    if (!stopped && isDeepStrictEqual(selected(), savedState.active.choices)) start();
  }
  function forget() {
    session++;
    login?.abort();
    info = undefined;
    if (!stopped) notify();
  }
  async function run(op: Operation | { action: "restore" | "sync" }) {
    const { active, draft } = savedState;
    if (op.action === "logout") { forget(); await logout(); return; }
    if (op.action === "discard") { save({ ...savedState, draft: null }); return; }
    const interactive = op.action === "login";
    const epoch = session;
    const version = pauseVersion;
    if (interactive) login = new AbortController();
    const signal = AbortSignal.any([shutdown.signal, ...(login ? [login.signal] : []), AbortSignal.timeout(300000)]);
    const token = await authorize(signal, interactive);
    signal.throwIfAborted();
    if (epoch !== session || op.action === "resume" && version !== pauseVersion) return;
    if (!token) { forget(); return; }
    if (!info || interactive || op.action === "refresh" || op.action === "export") {
      const result = await getInfo(token, active?.proof);
      signal.throwIfAborted();
      if (epoch !== session) return;
      info = result;
    }
    if (op.action === "restore" || interactive || op.action === "refresh") {
      if (!active && !draft && (!savedState.removed || interactive)) {
        const name = savedState.preferences?.name ?? deviceName ?? "PC " + randomUUID().slice(0, 6);
        await begin({ name, projects: [], text: false, history: false }, token, "device");
      }
      if (!stopped && savedState.draft?.purpose === "device") {
        if (savedState.draft.summary.approved) await finish(token);
        else nextPoll = Date.now() + 5000;
      }
      return;
    }
    if (op.action === "finish" && draft) {
      await finish(token);
      if (!stopped && enabled) await sync(token);
      return;
    }
    if (op.action === "approve" && active && info.pending.some(p => p.ticket === op.ticket)) {
      const email = info.pending.find(p => p.ticket === op.ticket)?.email;
      ack.parse(await c.api({ op: "approve", ticket: op.ticket, proof: active.proof, ...(email && { email }) }, token));
      if (info) info.pending = info.pending.filter(p => p.ticket !== op.ticket);
      message = "承認しました。追加した PC で登録が完了します。";
      return;
    }
    if (!active) throw new Error();
    if (op.action === "export") {
      if (info.remoteEmail) throw new RemoteFailure(403);
      return exportConnection(local, op.folder);
    }
    if ((op.action === "invite" || op.action === "unlink") && info.links) {
      const change = op.action === "invite" ? { op: "invite" as const, email: op.email } :
        { op: "unlink" as const, id: op.id, pc: op.pc };
      ack.parse(await c.api({ ...change, proof: active.proof }, token));
      const updated = await getInfo(token, active.proof);
      if (stopped || epoch !== session) return;
      info = updated;
      message = op.action === "invite" ? "申請を受け付けます。追加 PC で指定したアカウントにログインしてください。" :
        op.pc ? "別アカウントの閲覧と端末の送信を解除しました。" : "申請の受け付けを取り消しました。";
      return;
    }
    if (op.action === "remove") {
      stopSending();
      await begin({ ...active.choices, projects: [] }, token, "remove");
      if (!stopped) await finish(token);
      return;
    }
    if (op.action === "save" && !draft) {
      const input = op.choices;
      const keys = new Set(eligible().map(p => p.id));
      if (input.projects.some(p => !keys.has(p.project))) throw new Error();
      const granted = new Set(input.projects.map(p => p.project));
      const excluded = [...(savedState.excluded ?? []).filter(id => !keys.has(id)), ...[...keys].filter(id => !granted.has(id))];
      save({ ...savedState, preferences: input, excluded });
      message = "設定を保存しました。";
      if (enabled) await sync(token, true);
      return;
    }
    if (op.action === "resume" || op.action === "sync") {
      if (op.action === "resume") {
        if (version !== pauseVersion || draft) return;
        enabled = true;
      }
      await sync(token);
      return;
    }
    throw new Error();
  }
  function execute(op: Operation | { action: "restore" | "sync" }) {
    if (busy || !db || stopped) return;
    busy = true;
    message = "";
    const work = run(op).catch(e => {
      if (stopped) return;
      if (op.action === "resume" || op.action === "sync" || op.action === "save") stopSending();
      const code = e instanceof RemoteFailure ? e.status : 0;
      if (code === 412 && savedState.draft?.purpose === "remove") save({ ...savedState, draft: null });
      if (code === 410 && savedState.active) {
        stopSending();
        save({ ...savedState, active: null, draft: null, removed: true });
        forget();
      }
      if (code === 401 || code === 428 || code === 403 && ["restore", "login", "refresh", "finish"].includes(op.action)) forget();
      message = code === 409 && op.action === "invite" ? "所有者または追加済みのアカウントです。承認待ちを更新してください。" :
        code === 409 && op.action === "unlink" ? "受付状況が変わりました。承認待ちを更新して確認してください。" :
        code === 409 ? "登録済みの PC からの承認を待っています。" :
        code === 410 ? "この PC の登録は解除されました。再登録には所有者の許可が必要です。" :
        code === 412 ? "最後の承認元です。解除するには所有者の別の PC を先に登録してください。" :
        code === 422 ? "接続先が変わりました。Git の取得・送信先を確認して設定を保存してください。" :
        code === 429 && op.action === "invite" ? "別アカウントの受け付けと登録は合計50件までです。" :
        code === 429 ? "共有対象の件数や承認待ちの件数を確認してください。" :
        code === 401 || code === 428 ? "ログインが失効しました。もう一度ログインしてください。" :
        code === 403 ? "指定した Google アカウント、PC の許可と期限を確認してください。別のアカウントを選ぶにはログアウトしてください。" :
        "操作できません。接続とログインを確認して再試行してください。";
    }).finally(() => { busy = false; login = undefined; if (!stopped) notify(); });
    return work;
  }
  function tick() {
    if (stopped || !db) return;
    const now = Date.now();
    const { active, draft } = savedState;
    if (!busy && info && draft?.purpose === "device" && !draft.summary.approved && now >= nextPoll &&
        now < Date.parse(draft.summary.expiresAt)) {
      nextPoll = now + 5000;
      void execute({ action: "finish" });
    }
    if (!busy && enabled && active && info && !draft && now >= nextSync &&
        !service.confirmed().scanning && !isDeepStrictEqual(selected(), active.choices)) {
      nextSync = now + 10000;
      void execute({ action: "sync" });
    }
    void agent?.tick();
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
      const { active } = savedState;
      if (active) {
        for (const grant of active.result.grants) pause(db, grant);
        // 旧版で意図して外したものを更新後に勝手に送らない。
        if (!savedState.preferences) {
          const excluded = eligible().filter(p => !active.choices.projects.some(item => item.project === p.id)).map(p => p.id);
          save({ ...savedState, preferences: active.choices, excluded });
        }
      }
      timer = setInterval(tick, 2000);
      void execute({ action: "restore" });
    } catch {
      clearInterval(timer);
      db?.close();
      db = undefined;
      error = "接続設定・登録情報を確認";
    }
  }
  init();
  return {
    status, forget,
    // 送信を止めている間も、手元の一覧と同じ端末・プロジェクトを照合できるようにする。
    device(): LocalDevice | undefined {
      const active = db && savedState.active;
      if (!active) return;
      return { pc: active.proof.pc, generation: active.proof.generation,
        name: savedState.preferences?.name ?? active.choices.name,
        projects: active.mapping.map(({ slot }, i) => ({ slot, project: active.choices.projects[i]!.project })) };
    },
    restore() { void execute({ action: "restore" }); },
    async command(op: Operation): Promise<Status> {
      if (op.action === "import" && !db && !busy) {
        importConnection(local, op.folder, op.code);
        init();
        notify();
        return status();
      }
      if (op.action === "status" || !db) return status();
      if (op.action === "pause") { stopSending(); return status(); }
      if (op.action === "cancel") { login?.abort(); return status(); }
      if (busy) return status();
      const work = execute(op);
      if (op.action === "export") {
        const transferKey = await work;
        if (!transferKey) throw new Error();
        return { ...status(), transferKey };
      }
      return status();
    },
    local(grant: Access) {
      if (db && savedState.active && !enabled &&
          savedState.active.result.grants.some(g => g.slot === grant.slot && g.pc === grant.pc &&
            g.boardId === grant.boardId && g.generation === grant.generation && g.epoch === grant.epoch)) return "paused" as const;
      return agent?.local(grant);
    },
    change(ids?: string[]) { agent?.change(ids); },
    close() { stopped = true; shutdown.abort(); login?.abort(); clearInterval(timer); agent?.stop(false); db?.close(); db = undefined; },
  };
}
