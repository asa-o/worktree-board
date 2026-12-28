import { useCallback, useEffect, useState } from "react";
import type { Board, Detail } from "../board/model.ts";

function credentials() {
  const token = location.hash.slice(1);
  if (token) history.replaceState(null, "", location.pathname);
  try {
    if (token) sessionStorage.setItem("board.key", token);
    return token || sessionStorage.getItem("board.key");
  } catch {
    return token;
  }
}

const authorization = "Bearer " + credentials();
const unauthorized = "起動時に表示された URL を開き直してください。";
export type Save = (path: string, input: object, method?: "POST" | "PATCH") => Promise<void>;

export async function api<T>(path: string, input?: object, method = input ? "POST" : "GET", signal?: AbortSignal): Promise<T> {
  const response = await fetch("/api/" + path, {
    method, headers: { authorization, "Content-Type": "application/json" }, ...(signal ? { signal } : {}),
    ...(input ? { body: JSON.stringify(input) } : {}),
  }).catch(() => { throw new Error("サーバーに接続できません。"); });
  const data = await response.json();
  if (!response.ok) throw new Error(data.error ?? "読み込めませんでした。");
  return data as T;
}

// Authorization を URL に含めずに SSE を受け取る。接続し直したら必ず一覧を取り直す。
function subscribe(invalidate: () => void, status: (message: string) => void) {
  const controller = new AbortController();
  const { signal } = controller;
  let retry = 0;
  async function connect() {
    try {
      const response = await fetch("/api/events", { headers: { authorization }, signal });
      if (response.status === 401) return status(unauthorized);
      if (!response.ok || !response.body) throw new Error();
      const reader = response.body.pipeThrough(new TextDecoderStream()).getReader();
      let buffer = "";
      while (!signal.aborted) {
        const { value, done } = await reader.read();
        if (done) break;
        buffer += value;
        const events = buffer.split("\n\n");
        buffer = events.pop()!;
        if (events.some(event => event.includes("data: "))) {
          status("");
          invalidate();
        }
      }
    } catch { /* 接続が戻ったら再取得する。 */ }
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
  const [connection, setConnection] = useState("");
  const [error, setError] = useState("");
  const [detailError, setDetailError] = useState("");
  useEffect(() => {
    let stop = subscribe(refresh, setConnection);
    // オフラインに切り替わっても既存のストリームが直ちに閉じないブラウザがある。
    const reconnect = () => {
      stop();
      setConnection("更新通知に再接続中です。表示は前回の取得時点です。");
      stop = subscribe(refresh, setConnection);
    };
    window.addEventListener("offline", reconnect);
    window.addEventListener("online", reconnect);
    return () => {
      window.removeEventListener("offline", reconnect);
      window.removeEventListener("online", reconnect);
      stop();
    };
  }, [refresh]);
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    api<Board>(history ? "history" : "overview", undefined, "GET", signal).then(board => {
      if (!signal.aborted) {
        setData({ board, history });
        setError("");
      }
    }).catch(e => { if (!signal.aborted) setError(e.message); });
    return () => controller.abort();
  }, [history, revision]);
  useEffect(() => {
    setDetailError("");
    if (!selected) return;
    const controller = new AbortController();
    const { signal } = controller;
    api<Detail>("worktrees/" + selected, undefined, "GET", signal).then(value => {
      if (!signal.aborted) setDetail(value);
    }).catch(e => { if (!signal.aborted) setDetailError(e.message); });
    return () => controller.abort();
  }, [selected, revision]);
  const save: Save = async (path, body, method = "POST") => {
    try { await api(path, body, method); }
    finally { refresh(); }
  };
  return {
    board: data?.history === history ? data.board : undefined,
    detail: detail?.row.id === selected ? detail : undefined, error: connection || error, detailError, refresh, save,
  };
}
