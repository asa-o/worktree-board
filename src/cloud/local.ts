import { liveView, type LiveView } from "../cloud-contract/live.ts";
import { aliases } from "./state.ts";
import { automatic, connection } from "./connect.ts";
import { details } from "./details.ts";
import { options, registration2 } from "../cloud-contract/view.ts";
import { randomUUID } from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import { z } from "zod";
import type { Board } from "../board/model.ts";
import { RequestError } from "../board/settings.ts";
import { fields, id, type Registration } from "../cloud-contract/sync.ts";
import { repositoryId } from "../contracts.ts";
import { credentials, hash, paths, type Credentials } from "./credentials.ts";
import { extract } from "./extract.ts";
import { sender } from "./sender.ts";
import type { BoardService } from "../board/service.ts";
import { bindings, openState, setSharing, stop, transaction, type Binding } from "./state.ts";

export interface LocalInfo {
  excluded?: string[]; issues?: { project: string; warning: string }[];
  automatic?: boolean; paused?: boolean; completing?: boolean;
  enabled: boolean; message?: string; pending?: Registration | ReturnType<typeof registration2.parse>; bindings: Binding[];
  preview?: ReturnType<typeof extract> & { details?: ReturnType<typeof details> };
}
export type LocalApi = ((input?: unknown) => LocalInfo) & { live?: () => LiveView | null; connect?: (input: unknown) => Promise<unknown> };
export function shareBoard(file: string, source: DatabaseSync, service: BoardService) {
  return localShare(file, service.confirmed, (db, key) => sender(db, source, service, file, key));
}
const action = z.union([
  z.strictObject({ kind: z.enum(["preview", "prepare"]), project: repositoryId, allow: fields, options: options.default([]) }),
  z.strictObject({ kind: z.enum(["start", "stop"]), slot: id }),
  z.strictObject({ kind: z.enum(["exclude", "include", "renamed", "separate"]), project: repositoryId }),
  z.strictObject({ kind: z.literal("sharing"), on: z.boolean() }),
]);

export function localShare(file: string, board: () => Board,
  connect: (db: DatabaseSync, value: Credentials) => Omit<ReturnType<typeof sender>, "ready" | "busy"> & { busy?: () => boolean; ready?: () => boolean }, local?: string) {
  let db: DatabaseSync | undefined;
  let key: Credentials | undefined;
  let worker: ReturnType<typeof connect> | undefined;
  let pairing: ReturnType<typeof connection> | undefined;
  let error = "";
  function init(create: boolean) {
    if (db) return;
    const { state, target, fileId } = paths(file, local);
    const value = credentials(state, target, fileId, create);
    if (value) {
      db = openState(state, value.deviceId, value.created);
      key = value;
      worker = connect(db, value);
      pairing = connection(db, file, key, () => worker?.changed(true));
    }
  }
  if (file !== ":memory:") {
    try { init(false); } catch { error = "接続設定と元の DB を確認してください。復元後は失効と再登録が必要です。"; }
  } else error = "メモリ DB では共有できません。";
  const api: LocalApi = input => {
    if (error) return { enabled: false, bindings: [], message: error };
    let preview: LocalInfo["preview"];
    if (input) {
      const a = action.parse(input);
      if ("project" in a) {
        const b = board();
        if (a.project.startsWith("repo_pending_") || !b.projects.some(p => p.monitoring && p.id === a.project)) throw new RequestError(400, "監視状態を確認してください。");
        if (!("allow" in a)) {
          init(true);
          const store = db!;
          transaction(store, () => {
            if (a.kind === "exclude") store.prepare("INSERT OR IGNORE INTO excluded VALUES(?)").run(a.project);
            if (a.kind === "include") {
              store.prepare("DELETE FROM excluded WHERE project=?").run(a.project);
              store.prepare("UPDATE binding SET status='active',warning='' WHERE project=? AND warning='この PC のみ'").run(a.project);
            }
            if (a.kind === "renamed" || a.kind === "separate") {
              const row = store.prepare("SELECT slot FROM autolink WHERE project=? AND warning='接続先が変わりました'").get(a.project);
              if (!row) throw new RequestError(409, "接続先を再確認してください。");
              if (a.kind === "separate") {
                store.prepare("UPDATE binding SET project='',warning='旧接続先の履歴' WHERE slot=?").run(row.slot!);
                store.prepare("DELETE FROM autolink WHERE project=?").run(a.project);
              } else {
                store.prepare("UPDATE autolink SET stamp=NULL,linked=0,warning='' WHERE project=?").run(a.project);
                store.prepare("UPDATE binding SET status='active',warning='' WHERE slot=? AND warning='接続先が変わりました'").run(row.slot!);
              }
            }
            if (automatic(store).paused) setSharing(store, false);
          });
          worker?.changed(true);
        } else if (b.projects.find(p => p.id === a.project)?.localOnly ||
            db?.prepare("SELECT 1 FROM excluded WHERE project=?").get(a.project)) {
          throw new RequestError(409, "この PC のみのプロジェクトです。");
        } else if (a.kind === "preview") {
          const temporary = new Map<string, string>();
          const identify = (raw: string) => {
            if (!temporary.has(raw)) temporary.set(raw, randomUUID());
            return temporary.get(raw)!;
          };
          preview = extract(b, a.project, a.allow, identify);
          if (a.options.includes("detail") && !preview.partial) preview.details = details(b, a.project, preview.rows, identify);
        } else {
          init(true);
          const list = bindings(db!);
          if (list.length >= 16 || list.some(v => v.project === a.project)) throw new RequestError(409, "登録済みまたは上限です。");
          const slotId = randomUUID();
          const value = extract(b, a.project, a.allow, () => randomUUID());
          transaction(db!, () => {
            db!.prepare("INSERT INTO binding(slot,project,allow,status,omitted) VALUES(?,?,?,'waiting',?)")
              .run(slotId, a.project, JSON.stringify(a.allow), value.omitted);
            if (a.options.length) db!.prepare("INSERT INTO view_grant VALUES(?,?)").run(slotId, JSON.stringify({
              slotId, fields: a.allow, options: a.options, rows: value.rows.length, omitted: value.omitted,
            }));
          });
        }
      } else if (a.kind === "sharing") {
        const store = db;
        if (!store || !automatic(store).enabled && !bindings(store).some(b => b.status === "active" || b.status === "paused")) {
          throw new RequestError(409, "共有するプロジェクトを先に登録してください。");
        }
        transaction(store, () => setSharing(store, a.on));
        worker?.changed(true);
      } else if (db) {
        const store = db;
        transaction(store, () => {
          if (a.kind === "stop") stop(store, a.slot);
          else store.prepare(`UPDATE binding SET status=CASE WHEN EXISTS(SELECT 1 FROM binding WHERE status='paused')
            THEN 'paused' ELSE 'active' END WHERE slot=? AND status='waiting'`).run(a.slot);
        });
        worker?.changed(a.kind === "stop");
      }
    }
    const list = db ? bindings(db) : [];
    const waiting = list.filter(b => b.status === "waiting");
    const pending = key && waiting.length ? (waiting.some(b => b.permission) ?
      registration2.parse({ v: 2, deviceId: key.deviceId, digest: hash(key.secret), slots: waiting.map(b =>
        b.permission ?? { slotId: b.slot, fields: b.allow, rows: 0, omitted: b.omitted, options: [] }) }) :
      { v: 1 as const, deviceId: key.deviceId, digest: hash(key.secret), slots: waiting.map(b => ({ slotId: b.slot, fields: b.allow })) }) : undefined;
    const state = db?.prepare("SELECT warning,gap,dropped FROM sender").get();
    const message = [state?.warning, state?.gap ? "履歴の空白を検出" : "",
      state?.dropped ? "期限・上限による通知除外 " + state.dropped + " 件" : ""].filter(Boolean).join(" · ");
    const auto = db && automatic(db);
    const excluded = db?.prepare("SELECT project FROM excluded").all().map(v => String(v.project)) ?? [];
    const issues = (db?.prepare("SELECT project,warning FROM autolink WHERE warning!=''").all() as LocalInfo["issues"])
      ?.filter(issue => !excluded.includes(issue.project) && board().projects.some(p => p.id === issue.project && p.monitoring && !p.localOnly));
    const completing = db?.prepare("SELECT 1 FROM completion").get();
    return { enabled: true, ...(completing && { completing: true }), excluded, ...(issues && { issues }), ...(auto?.enabled && { automatic: true, paused: !!auto.paused }), message, bindings: list, ...(pending && { pending }), ...(preview && { preview }) };
  };
  api.live = () => {
    const store = db;
    if (!store || !key || !automatic(store).enabled) return null;
    const confirmed = board();
    const paused = !!automatic(store).paused;
    const slots = paused || !worker?.ready?.() ? [] : transaction(store, () => bindings(store).flatMap(b => {
      if (b.status !== "active" || !store.prepare("SELECT 1 FROM binding WHERE paired=1 AND slot=?").get(b.slot) ||
          !confirmed.projects.some(p => p.id === b.project && p.monitoring && !p.localOnly) ||
          store.prepare("SELECT 1 FROM excluded WHERE project=?").get(b.project)) return [];
      const identify = aliases(store, b.slot);
      const value = extract(confirmed, b.project, b.allow, identify);
      if (value.partial || value.rows.length > 200) return [];
      return [{ slotId: b.slot, rows: value.rows, details: b.permission?.options.includes("detail") ?
        details(confirmed, b.project, value.rows, identify) : null }];
    }));
    return liveView.parse({ deviceId: key.deviceId, slots, paused });
  };
  api.connect = async input => {
    if (error) throw new RequestError(409, error);
    init((input as { kind?: string })?.kind === "invite");
    if (!pairing) throw new RequestError(409, "未接続です。");
    return pairing.run(input);
  };
  return { api, busy: () => !!(worker?.busy?.() || pairing?.busy()), close() { pairing?.close(); worker?.close(); db?.close(); } };
}
