import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { join } from "node:path";
import { z } from "zod";
import { deleteApp, initializeApp, setLogLevel } from "firebase/app";
import { GoogleAuthProvider, initializeAuth, inMemoryPersistence, onAuthStateChanged, signInWithCredential } from "firebase/auth";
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

// ログイン待ちと購読は標準入出力の処理から離す。利用者ごとに Auth・Firestore を作り直す。
export function viewer(changed: () => void, localRows?: Parameters<typeof observePlaces>[4]) {
  const local = process.env.LOCALAPPDATA!;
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
  async function login(signal: AbortSignal) {
    const config = connection(local, signal);
    const credential = await desktopLogin(config.clientId, openBrowser,
      (body, abort) => exchangeCode(body, config.clientSecret, abort),
      AbortSignal.any([signal, AbortSignal.timeout(300000)]));
    signal.throwIfAborted();
    setLogLevel("silent");
    const app = initializeApp(config.app, randomUUID());
    const auth = initializeAuth(app, { persistence: inMemoryPersistence });
    const store = initializeFirestore(app, { localCache: memoryLocalCache() });
    signal.addEventListener("abort", () => {
      void terminate(store).finally(() => deleteApp(app)).catch(() => {});
    }, { once: true });
    const { user } = await signInWithCredential(auth, GoogleAuthProvider.credential(credential));
    signal.throwIfAborted();
    if (user.isAnonymous || !user.emailVerified) throw new Error();
    requestPage = async query => {
      const token = await user.getIdToken();
      signal.throwIfAborted();
      const reply = z.object({ status: z.string() }).parse(await config.api({ op: "graph", query }, token));
      return reply.status === "pending" || reply.status === "ready";
    };
    const unwatch = onAuthStateChanged(auth, current => {
      if (!signal.aborted && current?.uid !== user.uid) { stop(); state = "権限失効"; notify(); }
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

  return {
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
    async authorize(signal: AbortSignal) {
      const config = connection(local, signal);
      const credential = await desktopLogin(config.clientId, openBrowser,
        (body, abort) => exchangeCode(body, config.clientSecret, abort), signal);
      signal.throwIfAborted();
      setLogLevel("silent");
      const app = initializeApp(config.app, randomUUID());
      try {
        const auth = initializeAuth(app, { persistence: inMemoryPersistence });
        const { user } = await signInWithCredential(auth, GoogleAuthProvider.credential(credential));
        const result = await user.getIdTokenResult(true);
        if (!user.emailVerified || result.signInProvider !== "google.com" ||
            result.claims.aud !== config.projectId || result.claims.sub !== user.uid) throw new Error();
        signal.throwIfAborted();
        return result.token;
      } finally { await deleteApp(app); }
    },
    change(action: ReaderAction) {
      if (action === "close") { visible = false; pause(); return; }
      if (action === "logout") stop();
      visible = true;
      if (!session) {
        state = configured(local) ? "ログイン前" : "未設定";
        if (action === "login" && state === "ログイン前") {
          const controller = new AbortController();
          session = controller;
          state = "ログイン中";
          void login(controller.signal).catch(() => {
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
    stop,
  };
}
