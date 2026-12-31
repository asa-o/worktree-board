import { spawn } from "node:child_process";
import { once } from "node:events";
import { join } from "node:path";
import { z } from "zod";
import { onAuthStateChanged } from "firebase/auth";
import { account } from "./account.ts";
import { initializeFirestore, memoryLocalCache, terminate } from "firebase/firestore";
import { exchangeCode } from "./probe/google.ts";
import { desktopLogin } from "./probe/oauth.ts";
import { documents, observePlaces, type SharedBoard } from "./reader.ts";
import type { GraphRead } from "../cloud-contract/reader.ts";
import { configured, connection } from "./connection.ts";

export type ReaderAction = "open" | "close" | "login" | "logout" | "refresh";
export type Portion = SharedBoard & { revision: number; more: boolean };

async function openBrowser(url: URL) {
  const child = spawn(join(process.env.SystemRoot!, "System32", "rundll32.exe"),
    ["url.dll,FileProtocolHandler", url.href], { detached: true, windowsHide: true, stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
}

// 共有設定と閲覧で Auth を共有し、閲覧セッションの終了時に Firestore を破棄する。
export function viewer(changed: () => void, localRows?: Parameters<typeof observePlaces>[4],
  signedIn?: () => void, signedOut?: () => void) {
  const local = process.env.LOCALAPPDATA!;
  let owner: ReturnType<typeof account> | undefined;
  function current() {
    if (!owner) {
      const config = connection(local);
      owner = account(config, signal => desktopLogin(config.clientId, openBrowser,
        (body, abort) => exchangeCode(body, config.clientSecret, abort),
        AbortSignal.any([signal, AbortSignal.timeout(300000)])));
    }
    return owner;
  }
  let visible = false, revision = 0;
  let state: SharedBoard["state"] = "未設定";
  let session: AbortController | undefined;
  let reader: ReturnType<typeof observePlaces> | undefined;
  let reconnect: (() => void) | undefined;
  let requestPage: ((query: GraphRead) => Promise<boolean>) | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;
  function notify() {
    revision++;
    if (visible && !timer) timer = setTimeout(() => { timer = undefined; if (visible) changed(); }, 30);
  }
  function pause() {
    reader?.close();
    reader = undefined;
  }
  function stop() {
    pause();
    session?.abort();
    session = undefined;
    reconnect = undefined;
    requestPage = undefined;
    clearTimeout(timer);
    timer = undefined;
  }
  async function login(signal: AbortSignal, interactive: boolean) {
    const config = connection(local, signal);
    const sessionOwner = current();
    const token = await sessionOwner.token(signal, interactive);
    signal.throwIfAborted();
    const { auth, app } = sessionOwner;
    if (!token || !auth.currentUser) { stop(); state = "ログイン前"; notify(); return; }
    const user = auth.currentUser;
    if (interactive) signedIn?.();
    const store = initializeFirestore(app, { localCache: memoryLocalCache() });
    signal.addEventListener("abort", () => { void terminate(store).catch(() => {}); }, { once: true });
    requestPage = async query => {
      const token = await user.getIdToken();
      signal.throwIfAborted();
      const reply = z.object({ status: z.string() }).parse(await config.api({ op: "graph", query }, token));
      return reply.status === "pending" || reply.status === "ready";
    };
    const unwatch = onAuthStateChanged(auth, current => {
      if (!signal.aborted && current?.uid !== user.uid) { stop(); signedOut?.(); state = "権限失効"; notify(); }
    });
    let sync = 0;
    let start = 0, issued = 0;
    async function connect(force: boolean) {
      if (!visible || signal.aborted) return;
      const serial = ++sync;
      const result = await user.getIdTokenResult(true);
      if (signal.aborted || !visible || sync !== serial) return;
      const at = Date.parse(result.issuedAtTime);
      if (result.signInProvider !== "google.com" || result.claims.aud !== config.projectId ||
          result.claims.sub !== user.uid || !Number.isFinite(at)) throw new Error();
      start = performance.now();
      issued = at;
      if (!force && reader) { notify(); return; }
      pause();
      reader = observePlaces(documents(store), config.boardId, () => issued + performance.now() - start, notify, localRows);
      notify();
    }
    const refresh = (force = true) => {
      void connect(force).catch(() => {
        if (!signal.aborted) { stop(); state = "認証失敗"; notify(); }
      });
    };
    reconnect = refresh;
    const tick = setInterval(() => refresh(false), 300000);
    signal.addEventListener("abort", () => { clearInterval(tick); unwatch(); }, { once: true });
    state = "接続中";
    notify();
    refresh();
  }

  async function logout() {
    stop();
    signedOut?.();
    state = "ログイン前";
    notify();
    if (owner) await owner.logout();
  }
  const api = {
    async graph(query: GraphRead) {
      const active = reader;
      if (!active || !visible || !requestPage) throw new Error();
      try { return await active.readGraph(query); }
      catch (e) {
        if (active !== reader || !visible || !(e && typeof e === "object" && "code" in e && e.code === "permission-denied"))
          throw e;
        const slot = active.current().slots.find(s => s.slot === query.slot);
        if (!slot?.online || slot.view?.version !== query.version || !slot.options.includes(query.kind) ||
            !await requestPage(query) || active !== reader) throw e;
        return null;
      }
    },
    async authorize(signal: AbortSignal, interactive: boolean) {
      const token = await current().token(signal, interactive);
      // 通常表示を開いたまま「共有設定」で再ログインした場合も購読を再開する。
      if (token && interactive && visible && !session) await api.change("open");
      return token;
    },
    logout,
    async change(action: ReaderAction) {
      if (action === "close") { visible = false; pause(); return; }
      if (action === "logout") return logout();
      visible = true;
      if (!session) {
        state = configured(local) ? "ログイン前" : "未設定";
        if (state === "ログイン前") {
          const controller = new AbortController();
          session = controller;
          state = action === "login" ? "ログイン中" : "接続中";
          void login(controller.signal, action === "login").catch(() => {
            if (!controller.signal.aborted) { stop(); state = "認証失敗"; notify(); }
          });
        }
      } else if (action === "refresh" || action === "open" && !reader) {
        reconnect?.();
      }
      notify();
    },
    read(offset: number, expected?: number): Portion {
      if (offset && revision !== expected) throw new Error();
      const data = reader?.current() ?? { state, now: 0, slots: [] };
      // 1枠は最大512 KiB。IPC の4 MiB を越えないように目録の同じ改訂を分割する。
      return { ...data, slots: data.slots.slice(offset, offset + 4), more: data.slots.length > offset + 4, revision };
    },
    active() {
      if (!visible || !reader) throw new Error();
      return reader;
    },
    async stop() { stop(); await owner?.close(); },
  };
  return api;
}
