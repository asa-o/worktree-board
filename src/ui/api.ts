import { browserSession, expired } from "./session.ts";
import { protocol } from "../cloud-contract/browser.ts";
import { useCallback, useEffect, useEffectEvent, useState } from "react";
import type { Board, Detail, Update } from "../board/model.ts";

// 起動時の表示指定も認証情報と一緒にアドレス欄から取り除く。API に渡すのは鍵だけ。
const startup = /^#([\w-]+)&motion=on$/.exec(location.hash);
export const animateOnOpen = !!startup;

function credentials() {
  const token = startup?.[1] ?? location.hash.slice(1);
  if (token) history.replaceState(null, "", location.pathname);
  try {
    if (token) sessionStorage.setItem("board.key", token);
    return token || sessionStorage.getItem("board.key");
  } catch {
    return token;
  }
}

// PC の画面は Firebase への送信とは別のオリジンに置く。鍵・作業データは親へ返さない。
export const embedded = location.pathname === "/pc";
let hosting = "";
export function notifyHost(action: "ready" | "expired" | "all" | "notices" | "logout" | "manage" | "disconnect") {
  if (hosting) window.parent.postMessage({ board: action }, hosting);
}
async function connect() {
  const invitation = startup?.[1] ?? location.hash.slice(1);
  history.replaceState(null, "", location.pathname);
  if (window.parent === window) return;
  try {
    if (!invitation) {
      const response = await fetch("/pc/info", { method: "POST", redirect: "error", mode: "same-origin" });
      if (!response.ok) return;
      const info = await response.json();
      if (info.version !== protocol || typeof info.hosting !== "string") return;
      hosting = info.hosting;
      return await browserSession(hosting);
    }
    if (!/^[\w-]{43}$/.test(invitation)) return;
    const response = await fetch("/pc/connect", {
      method: "POST", headers: { authorization: "Bearer " + invitation }, redirect: "error", mode: "same-origin",
    });
    if (response.status === 401) {
      hosting = (await response.json()).hosting;
      notifyHost("expired");
      return;
    }
    if (!response.ok) return;
    const result = await response.json();
    hosting = result.hosting;
    notifyHost("ready");
    return result.token;
  } catch { return; }
}
const key = embedded ? await connect() : credentials();
const authorization = "Bearer " + key;
const unauthorized = "起動時に表示された URL を開き直してください。";
export type Save = (path: string, input: object, method?: "POST" | "PATCH") => Promise<void>;

let writes = 0;
let preparing = "", restarting = false;
let selectedForUpdate: string | null | undefined;
export function rememberSelection(id: string | null | undefined) { selectedForUpdate = id; }
export function restoreSelection() {
  if (!embedded) return;
  try {
    const id = sessionStorage.getItem("board.after-update");
    sessionStorage.removeItem("board.after-update");
    if (id && /^wt_[\w-]{1,80}$/.test(id)) return id;
  } catch { /* 保存不可なら通常の初期選択 */ }
}
function resume() {
  preparing = "";
  document.body.inert = false;
}
async function updateEvent(name: string, id: string) {
  if (!embedded || !hosting || !key || !/^[\w-]{43}$/.test(id)) return;
  if (name === "prepare") {
    const ready = !writes && !document.querySelector("dialog[open], [role=dialog], details[open] form, textarea, [contenteditable=true]");
    if (ready) { preparing = id; document.body.inert = true; }
    try { await api("update", { id, ready }); }
    catch { if (preparing === id && !restarting) resume(); }
  } else if (preparing === id && name === "resume") resume();
  else if (preparing === id && name === "restart") {
    restarting = true;
    if (selectedForUpdate) {
      try { sessionStorage.setItem("board.after-update", selectedForUpdate); } catch { /* 保存不可 */ }
    }
    // 古いフレームからの書き込みは禁止したまま、同じ待ち受け先での復帰を待つ。
    for (let attempt = 0; attempt < 60; attempt++) {
      await new Promise(resolve => setTimeout(resolve, 1500));
      try {
        const response = await fetch("/pc/info", { method: "POST", mode: "same-origin", redirect: "error",
          signal: AbortSignal.timeout(1500) });
        if (response.ok && (await response.json()).hosting === hosting) break;
      } catch { /* 再起動中 */ }
    }
    window.parent.postMessage({ board: "restarted" }, hosting);
  }
}

export async function api<T>(path: string, input?: object, method = input ? "POST" : "GET", signal?: AbortSignal): Promise<T> {
  const writing = input && path !== "update";
  if (writing) writes++;
  try { return await request<T>(path, input, method, signal); }
  finally { if (writing) writes--; }
}

async function request<T>(path: string, input: object | undefined, method: string, signal?: AbortSignal) {
  const response = await fetch("/api/" + path, {
    method, headers: { authorization, "Content-Type": "application/json" }, ...(signal ? { signal } : {}),
    ...(input ? { body: JSON.stringify(input) } : {}),
  }).catch(() => { throw new Error("サーバーに接続できません。"); });
  if (response.status === 401 && !restarting) expired();
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "読み込めませんでした。");
  return data as T;
}

// PC 側で抽出した共有可能な行だけを、認証時に確定した親へ渡す。
if (embedded && hosting && key) {
  let loading = false;
  const publish = async () => {
    if (loading || document.hidden) return;
    loading = true;
    try {
      const value = await api("live");
      window.parent.postMessage({ board: "live", value }, hosting);
    } catch { window.parent.postMessage({ board: "live", value: null }, hosting); }
    finally { loading = false; }
  };
  void publish();
  setInterval(publish, 3000);
  document.addEventListener("visibilitychange", publish);
}

if (embedded && hosting && key) window.addEventListener("message", event => {
  const { data } = event;
  if (event.origin !== hosting || event.source !== window.parent || data?.board !== "prove" ||
      typeof data.ticket !== "string" || data.ticket.length !== 36) return;
  const reply = (ok: boolean) => window.parent.postMessage({ board: "proved", ticket: data.ticket, ok }, hosting);
  void api("connect", { kind: "prove", ticket: data.ticket }).then(() => reply(true), () => reply(false));
});

export async function enroll() {
  if (!embedded || !key || !hosting) throw new Error("PC の起動 URL から開いてください。");
  const request = await api<{ ticket: string }>("connect", { kind: "invite" });
  await new Promise<void>((resolve, reject) => {
    const timer = setTimeout(() => end("承認がタイムアウトしました。"), 120000);
    function end(error?: string) {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      if (error) reject(new Error(error)); else resolve();
    }
    function receive(e: MessageEvent) {
      if (e.source === window.parent && e.origin === hosting && e.data?.board === "approval" && e.data.ticket === request.ticket) end(e.data.error);
    }
    window.addEventListener("message", receive);
    window.parent.postMessage({ board: "approve", request }, hosting);
  });
  await api("connect", { kind: "complete", ticket: request.ticket });
}

// Authorization を URL に含めずに SSE を受け取る。接続し直したら必ず一覧を取り直す。
function subscribe(update: (message: Update, signal: AbortSignal) => Promise<void>, status: (message: string) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let retry = 0;
  async function connect() {
    try {
      const response = await fetch("/api/events", { headers: { authorization }, signal });
      if (response.status === 401) { expired(); return status(unauthorized); }
      if (!response.ok || !response.body) throw new Error();
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const events = buffer.split("\n\n");
        buffer = events.pop()!;
        for (const event of events) {
          if (restarting) return;
          const message = /^event: (prepare|resume|restart)\ndata: ([\w-]+)$/.exec(event);
          if (message) { void updateEvent(message[1]!, message[2]!); continue; }
          if (event.startsWith("event: disconnected")) { expired(); return; }
          const line = event.split("\n").find(line => line.startsWith("data: "));
          if (!line || signal.aborted) continue;
          status("");
          await update(JSON.parse(line.slice(6)), signal);
        }
      }
    } catch { /* 接続が戻ったら再取得する。 */ }
    if (restarting) return;
    if (preparing) resume();
    if (!signal.aborted) {
      status("更新通知に再接続中です。表示は前回の取得時点です。");
      retry = window.setTimeout(connect, 1500);
    }
  }
  void connect();
  return () => { controller.abort(); clearTimeout(retry); };
}

export function useBoard(history: boolean, selected: string | null) {
  const [revision, setRevision] = useState(0);
  const refresh = useCallback(() => setRevision(value => value + 1), []);
  const [data, setData] = useState<{ board: Board; history: boolean }>();
  const [detail, setDetail] = useState<Detail>();
  const [detailRevision, reloadDetail] = useState(0);
  const [connection, setConnection] = useState("");
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  const applyDetail = useEffectEvent((value: Detail) => {
    if (value.row.id !== selected) return;
    setDetailError("");
    setDetail(old => old?.row.id === selected && old.sequence > value.sequence ? old : value);
  });
  const refreshHistory = useEffectEvent((patch: Map<string, Detail>) => {
    // 保管時の表示は固定でも、対応する現在の場所が変わると操作可否が変わる。
    const place = detail?.row.snapshot.worktreeId;
    if (detail?.row.id === selected && detail.row.archived === "task" && place && patch.has(place)) {
      reloadDetail(n => n + 1);
    }
  });
  useEffect(() => {
    if (!key) return setError(unauthorized);
    const controller = new AbortController();
    const path = history ? "history" : "overview";
    let current: Board | undefined;
    function show(board: Board) {
      current = board;
      setData({ board, history });
      setError("");
    }
    async function load(signal: AbortSignal) {
      try {
        const board = await api<Board>(path, undefined, "GET", signal);
        if (!signal.aborted) {
          show(board);
          reloadDetail(n => n + 1);
        }
      } catch (e) {
        if (!signal.aborted) {
          current = undefined;
          setError((e as Error).message);
        }
      }
    }
    const first = load(controller.signal);
    let initial = true;
    async function update({ changed, ...status }: Update, signal: AbortSignal) {
      await first;
      if (signal.aborted) return;
      const opening = initial;
      initial = false;
      if (opening && current && current.sequence === status.sequence) {
        show({ ...current, ...status });
        return;
      }
      // 行の追加・削除、通番の飛び、再接続時は件数を含め全体を照合し直す。
      if (!current || !changed || status.sequence > current.sequence + (changed.length ? 1 : 0)) return load(signal);
      if (status.sequence < current.sequence) return;
      try {
        const values = await Promise.all(changed.map(id => api<Detail>("worktrees/" + id, undefined, "GET", signal)));
        if (signal.aborted) return;
        const patch = new Map(values.map(value => [value.row.id, value]));
        show({ ...current, ...status, rows: current.rows.map(row => patch.get(row.id)?.row ?? row) });
        for (const value of values) applyDetail(value);
        if (history) refreshHistory(patch);
      } catch {
        if (!signal.aborted) await load(signal);
      }
    }
    let stop = subscribe(update, setConnection);
    // オフラインに切り替わっても既存のストリームが直ちに閉じないブラウザがある。
    const reconnect = () => {
      stop();
      setConnection("更新通知に再接続中です。表示は前回の取得時点です。");
      stop = subscribe(update, setConnection);
    };
    window.addEventListener("offline", reconnect);
    window.addEventListener("online", reconnect);
    return () => {
      controller.abort();
      window.removeEventListener("offline", reconnect);
      window.removeEventListener("online", reconnect);
      stop();
    };
  }, [history, revision]);
  useEffect(() => {
    setDetailError("");
    if (!selected) {
      setDetail(undefined);
      return;
    }
    const controller = new AbortController();
    const { signal } = controller;
    api<Detail>("worktrees/" + selected, undefined, "GET", signal).then(value => {
      if (!signal.aborted) applyDetail(value);
    }).catch(e => { if (!signal.aborted) setDetailError(e.message); });
    return () => controller.abort();
  }, [selected, detailRevision]);
  const save: Save = async (path, body, method = "POST") => {
    try { await api(path, body, method); }
    finally { refresh(); }
  };
  return {
    board: data?.history === history ? data.board : undefined,
    detail: detail?.row.id === selected ? detail : undefined, error: connection || error, detailError, refresh, save,
  };
}
