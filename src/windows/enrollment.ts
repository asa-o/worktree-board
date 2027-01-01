import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import os from "node:os";
import { dirname, join } from "node:path";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import { directory, readFile } from "../activity/files.ts";
import type { BoardService } from "../board/service.ts";
import { dpapi, identity as fileId } from "../protected.ts";
import { origin } from "../cloud/origin.ts";
import { alias, digest, id, unique } from "../cloud-contract/sync.ts";
import { repositoryId } from "../contracts.ts";
import type { Git } from "../git/read.ts";
import { databasePath, localPath } from "../git/storage.ts";
import { certificate, endpoint, generate, identity, inspect, link, resolveRoute, route, type Endpoint } from "./connection.ts";
import { channel, type Channel, type Update } from "./direct.ts";
import { reader } from "./reader.ts";
import { sender } from "./sender.ts";

const project = z.strictObject({ project: repositoryId, name: alias });
const choices = z.strictObject({ automatic: z.literal(true).optional(), text: z.boolean(), history: z.boolean(),
  projects: z.array(project).max(16).refine(ps => unique(ps.map(p => p.project))) });
const folder = z.string().min(1).max(4096);
export const operation = z.discriminatedUnion("action", [
  z.strictObject({ action: z.enum(["status", "connect", "disconnect", "pause", "resume", "refresh"]) }),
  z.strictObject({ action: z.literal("setup"), name: alias }),
  z.strictObject({ action: z.enum(["export", "inspect"]), folder }),
  z.strictObject({ action: z.literal("approve"), token: id, endpoint }),
  z.strictObject({ action: z.literal("address"), pc: id, endpoint }),
  z.strictObject({ action: z.literal("remove"), pc: id }),
  z.strictObject({ action: z.literal("save"), pc: id, choices }),
]);
export type Operation = z.infer<typeof operation>;
export type Choices = z.infer<typeof choices>;
const card = certificate.extend({ v: z.literal(1), name: alias });
const peer = card.extend({ endpoint, route, choices: choices.extend({
  projects: z.array(project.extend({ slot: id, stamp: digest })).max(16),
}) });
type Peer = z.infer<typeof peer>;
const profile = z.strictObject({ v: z.literal(1), owner: identity, name: alias, file: z.string(),
  active: z.boolean(), matchKey: digest, peers: z.array(peer).max(8).refine(ps => unique(ps.map(p => p.pc))) });
type Profile = z.infer<typeof profile>;
export type LocalDevice = {
  pc: string; generation: number; name: string;
};
type Fingerprint = { name: string; fingerprint: string };
export type PeerStatus = Fingerprint & {
  pc: string; endpoint: Endpoint; choices: Choices; status: string; reports: string[];
};
export type Status = {
  ready: boolean; active: boolean; enabled: boolean; state: string; name: string; fingerprint: string;
  automaticOnly?: boolean;
  message: string; peers: PeerStatus[]; addresses: { name: string; ip: string }[];
  candidate?: Fingerprint & { token: string };
};
export function windowsDeviceName() {
  try { return alias.safeParse(os.hostname().trim()).data; } catch { return undefined; }
}

function addresses() {
  try {
    return Object.entries(os.networkInterfaces()).flatMap(([name, list]) =>
      (list ?? []).flatMap(a => !a.internal && a.family === "IPv4" && endpoint.shape.local.safeParse(a.address).success
        ? [{ name, ip: a.address }] : []));
  } catch { return []; }
}
const publicFile = "WorktreeBoard.peer";
function cardPath(folder: string) {
  if (!localPath(folder)) throw new Error();
  return databasePath(join(directory(folder), publicFile), [], true);
}
function fingerprint(person: z.infer<typeof certificate>) {
  return inspect(person).fingerprint256.replaceAll(":", "").match(/.{8}/g)!.join(" ");
}

type Session = {
  peer: Peer; state: string; retry: number; close?: (() => void) | undefined;
  channel?: Channel | undefined; publisher?: ReturnType<typeof sender> | undefined;
  updating?: boolean; retryProjects?: number; problem?: string;
};

export function sharingController(file: string, source: DatabaseSync, service: BoardService, git: Git, notify: () => void) {
  const path = join(dirname(file), "direct-v1.dpapi");
  const fallback = windowsDeviceName() ?? "この PC";
  let config: Profile | undefined, error = "", stopped = false;
  // 起動時は明示的に自動共有を許可した相手に限る。手動の相手を巻き込まない。
  let mode: "automatic" | "all" | "paused" = "automatic";
  const selected = (p: Peer) => !!p.choices.automatic || !!p.choices.projects.length;
  const sending = (p: Peer) => !stopped && !!config?.active &&
    (mode === "all" ? selected(p) : mode === "automatic" && !!p.choices.automatic);
  const enabled = () => !!config?.peers.some(sending);
  const eligible = () => service.confirmed().projects.filter(p => p.monitoring && !p.localOnly);
  let candidate: { token: string; until: number; card: z.infer<typeof card> } | undefined;
  const sessions = new Map<string, Session>();
  let debounce: NodeJS.Timeout | undefined;
  function changed() {
    if (!debounce && !stopped) debounce = setTimeout(() => { debounce = undefined; notify(); }, 60);
  }
  const shared = reader(() => !!config?.active, changed, reconnect);
  function save(next: Profile) {
    databasePath(path, [], false);
    const data = dpapi(Buffer.from(JSON.stringify(profile.parse(next))), true);
    const temp = path + "." + randomUUID() + ".tmp";
    writeFileSync(temp, data, { flag: "wx", flush: true });
    renameSync(temp, path);
    config = next;
    changed();
  }
  function sendEmpty(s: Session) {
    s.channel?.send({ kind: "catalog", pc: config!.owner.pc, recipient: s.peer.pc, slots: [] });
  }
  function updatePeer(s: Session, updated: Peer) {
    save({ ...config!, peers: config!.peers.map(p => p.pc === updated.pc ? updated : p) });
    s.peer = updated;
  }
  // 自動共有では追加・監視停止も反映する。既存の接続先の照合値は自動で更新しない。
  async function reconcile(s: Session) {
    const peer = s.peer;
    if (!peer.choices.automatic || !sending(peer) || s.updating || Date.now() < (s.retryProjects ?? 0)) return;
    const targets = eligible();
    const previous = new Map(peer.choices.projects.map(p => [p.project, p]));
    if (targets.length === previous.size && targets.every(p => previous.has(p.id))) {
      if (!s.publisher && targets.length) publish(s);
      else s.problem = "";
      return;
    }
    s.publisher?.stop();
    s.publisher = undefined;
    if (targets.length > 16) {
      s.problem = "監視対象が16件を超えたため、この相手への自動共有を停止しています。";
      return;
    }
    s.updating = true;
    const current = () => sessions.get(peer.pc) === s && s.peer === peer && sending(peer);
    try {
      const projects: Peer["choices"]["projects"] = [];
      for (const [i, p] of targets.entries()) {
        const old = previous.get(p.id);
        if (old) { projects.push(old); continue; }
        const { stamp } = await origin(git, p, Buffer.from(config!.matchKey, "hex"), i + 1);
        if (!current()) return;
        projects.push({ project: p.id, name: alias.safeParse(p.name).data ?? "プロジェクト " + (i + 1),
          stamp, slot: randomUUID() });
      }
      const latest = eligible();
      if (!current() || latest.length !== projects.length || latest.some((p, i) => p.id !== projects[i]!.project)) return;
      updatePeer(s, { ...peer, choices: { ...peer.choices, projects } });
      publish(s);
    } catch {
      if (current()) {
        s.problem = "自動共有の対象と保存先を確認してください。";
        s.retryProjects = Date.now() + 30000;
      }
    } finally { s.updating = false; }
  }
  function publish(s: Session) {
    s.publisher?.stop();
    s.publisher = undefined;
    s.problem = "";
    s.retryProjects = 0;
    if (!config || !sending(s.peer)) { sendEmpty(s); return; }
    if (s.peer.choices.automatic) {
      const targets = eligible();
      if (targets.length !== s.peer.choices.projects.length ||
          targets.some(p => !s.peer.choices.projects.some(item => item.project === p.id))) {
        sendEmpty(s);
        void reconcile(s);
        return;
      }
    }
    if (!s.peer.choices.projects.length) { sendEmpty(s); return; }
    s.publisher = sender(source, service, git, config.owner.pc, s.peer.pc,
      Buffer.from(config.matchKey, "hex"), s.peer.choices, () => s.channel);
    s.publisher.refresh();
  }
  function start(s: Session) {
    if (stopped || !config?.active || s.close) return;
    const local = config.owner.pc, p = s.peer;
    s.state = "接続中";
    changed();
    try {
      s.close = link(config.owner, p, p.endpoint, p.route,
        state => { s.state = state; changed(); },
        socket => {
          let accept: (data: Update) => void;
          const connection = channel(socket, data => accept(data), () => s.publisher?.refresh(),
            async query => s.publisher?.answer(query));
          s.channel = connection;
          accept = shared.connect(p.pc, p.name, local, connection);
          s.state = "接続済み";
          if (s.publisher) s.publisher.refresh();
          else sendEmpty(s);
          changed();
        },
        reason => {
          s.close = undefined;
          s.channel = undefined;
          shared.disconnect(p.pc);
          s.retry = Date.now() + 5000;
          s.state = reason;
          changed();
        });
    } catch {
      s.retry = Date.now() + 30000;
      s.state = "証明書を確認";
    }
  }
  function reconnect() {
    for (const s of sessions.values()) if (!s.close) start(s);
  }
  function closeSession(s: Session) {
    s.publisher?.stop();
    s.publisher = undefined;
    s.close?.();
    shared.disconnect(s.peer.pc, true);
    s.state = "停止中";
  }
  function register(p: Peer) {
    const s: Session = { peer: p, retry: 0, state: "停止中" };
    sessions.set(p.pc, s);
    publish(s);
    start(s);
  }
  function pause() {
    mode = "paused";
    sessions.forEach(publish);
    changed();
  }
  try {
    if (existsSync(path)) {
      databasePath(path, [], true);
      if (statSync(path).size > 512 * 1024) throw new Error();
      const stored = profile.parse(JSON.parse(dpapi(readFileSync(path), false).toString()));
      if (stored.file !== fileId(file)) throw new Error();
      inspect(stored.owner);
      config = stored;
      stored.peers.forEach(register);
    }
  } catch { error = "直接接続の設定または証明書を確認してください。手元の作業は使えます。"; }
  const timer = setInterval(() => {
    for (const s of sessions.values()) {
      if (Date.now() >= s.retry && !s.close) start(s);
      void reconcile(s);
      void s.publisher?.tick();
    }
  }, 1000);
  function state() {
    return error ? "要確認" : !config ? "未設定" : !config.active ? "接続オフ" : enabled() ? "共有中" : "共有オフ";
  }
  function status(message = ""): Status {
    const peers: PeerStatus[] = Array.from(sessions.values(), s => {
      const p = s.peer;
      return { pc: p.pc, endpoint: p.endpoint, name: p.name, fingerprint: newFingerprint(p),
        choices: choices.parse({ ...p.choices, projects: p.choices.projects.map(({ project, name }) => ({ project, name })) }),
        status: s.state, reports: s.problem ? [s.problem] : s.publisher?.reports() ?? [] };
    });
    return { ready: !!config, active: !!config?.active, enabled: enabled(), automaticOnly: mode === "automatic",
      state: state(), message: message || error,
      name: config?.name ?? fallback, fingerprint: config ? newFingerprint(config.owner) : "", peers, addresses: addresses() };
  }
  function newFingerprint(c: z.infer<typeof certificate>) {
    try { return fingerprint(c); } catch { return "証明書の期限を確認してください"; }
  }
  function bind(target: Endpoint, pc: string) {
    if (target.role === "listen" && config!.peers.some(p => p.pc !== pc && p.endpoint.role === "listen" &&
      p.endpoint.local === target.local && p.endpoint.port === target.port)) throw new Error();
    return resolveRoute(target);
  }
  async function command(op: Operation): Promise<Status> {
    if (op.action === "status") return status();
    if (op.action === "pause") { pause(); return status(); }
    try {
      if (op.action === "setup") {
        if (error) return status();
        if (!config) {
          if (existsSync(path)) throw new Error();
          save({ v: 1, file: fileId(file), name: op.name, owner: generate(), matchKey: randomBytes(32).toString("hex"),
            active: false, peers: [] });
        } else save({ ...config, name: op.name });
        return status("この PC の表示名と証明書を保存しました。");
      }
      if (!config || stopped) throw new Error();
      const { owner, peers } = config;
      if (op.action === "export") {
        const data = { v: 1, name: config.name, pc: owner.pc, der: owner.der };
        writeFileSync(cardPath(op.folder), JSON.stringify(card.parse(data)), { flag: "wx", flush: true });
        return status("WorktreeBoard.peer を作成しました。");
      }
      if (op.action === "inspect") {
        candidate = undefined;
        const item = card.parse(readFile(cardPath(op.folder), 8192));
        if (item.pc === owner.pc || peers.some(s => s.pc === item.pc) || peers.length >= 8) {
          return status("自分自身や登録済みの PC は追加できません。登録上限は8台です。");
        }
        const value = fingerprint(item);
        candidate = { token: randomUUID(), until: Date.now() + 300000, card: item };
        return { ...status(), candidate: { token: candidate.token, name: item.name, fingerprint: value } };
      }
      if (op.action === "approve") {
        if (!candidate || op.token !== candidate.token || candidate.until <= Date.now()) return status("もう一度証明書を読み込んでください。");
        const item = candidate.card;
        inspect(item);
        const p = { ...item, endpoint: op.endpoint, route: bind(op.endpoint, item.pc),
          choices: { text: false, history: false, projects: [] } };
        save({ ...config, peers: [...peers, p] });
        candidate = undefined;
        register(p);
        return status("PC を登録しました。共有対象を選択してください。");
      }
      if (op.action === "connect" || op.action === "disconnect") {
        const active = op.action === "connect";
        if (!active) {
          mode = "automatic";
          config.active = false;
          sessions.forEach(closeSession);
          changed();
        }
        save({ ...config, active });
        if (active) { sessions.forEach(publish); reconnect(); }
        return status();
      }
      if (op.action === "refresh") { reconnect(); return status(); }
      if (op.action === "resume") {
        if (!config.active || !peers.some(selected)) throw new Error();
        mode = "all";
        for (const s of sessions.values()) if (!s.publisher) publish(s);
        changed();
        return status();
      }
      if (!("pc" in op)) throw new Error();
      const s = sessions.get(op.pc);
      if (!s) throw new Error();
      const rest = peers.filter(p => p.pc !== op.pc);
      if (op.action === "remove") {
        save({ ...config, peers: rest });
        closeSession(s);
        sessions.delete(op.pc);
        if (!rest.some(selected)) mode = "automatic";
        return status("登録を解除しました。");
      }
      if (op.action === "address") {
        const updated = { ...s.peer, endpoint: op.endpoint, route: bind(op.endpoint, op.pc) };
        save({ ...config, peers: [...rest, updated] });
        closeSession(s);
        register(updated);
        return status("接続先を更新しました。");
      }
      const projects = [];
      if (op.choices.automatic && (!op.choices.text || !op.choices.history ||
          op.choices.projects.length !== eligible().length)) throw new Error();
      for (const item of op.choices.projects) {
        const local = service.confirmed().projects.find(p => p.id === item.project && p.monitoring && !p.localOnly);
        if (!local) throw new Error();
        const { stamp } = await origin(git, local, Buffer.from(config.matchKey, "hex"), 1);
        projects.push({ ...item, stamp, slot: randomUUID() });
      }
      const updated = { ...s.peer, choices: { ...op.choices, projects } };
      updatePeer(s, updated);
      if (!config.peers.some(selected)) mode = "automatic";
      publish(s);
      return status("共有対象を保存しました。");
    } catch {
      if (op.action === "disconnect") return status("接続を停止しましたが、保存できません。再起動前に設定を確認してください。");
      return status(op.action === "address" || op.action === "approve" ?
        "接続経路を確認できません。LAN・VPN、両方の IP と待受ポートの重複を確認してください。" :
        op.action === "export" || op.action === "inspect" ? "ファイルと保存先を確認してください。既存ファイルには上書きしません。" :
        "設定を更新できません。対象と保存先を確認してください。");
    }
  }
  return {
    reader: shared, command, status: () => ({ state: state() }),
    device(): LocalDevice | undefined {
      if (config?.active) return { pc: config.owner.pc, name: config.name, generation: 1 };
    },
    change(ids?: string[]) {
      for (const s of sessions.values()) {
        void reconcile(s);
        s.publisher?.change(ids);
      }
    },
    close() { stopped = true; clearTimeout(debounce); clearInterval(timer); sessions.forEach(closeSession); },
  };
}
