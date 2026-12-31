import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { deleteApp, initializeApp, setLogLevel } from "firebase/app";
import { GoogleAuthProvider, initializeAuth, inMemoryPersistence, onAuthStateChanged, signInWithCredential } from "firebase/auth";
import { initializeFirestore, memoryLocalCache, terminate } from "firebase/firestore";
import { readFile } from "../activity/files.ts";
import { id } from "../cloud-contract/sync.ts";
import { production } from "../cloud-contract/environment.ts";
import { exchangeCode, loginConfig } from "./probe/google.ts";
import { desktopLogin } from "./probe/oauth.ts";
import { documents, observePlaces, type SharedBoard } from "./reader.ts";

const target = z.strictObject({ v: z.literal(3), projectId: production.shape.projectId, boardId: id });
export type ReaderAction = "open" | "close" | "login" | "logout" | "refresh";
export type Portion = SharedBoard & { revision: number; more: boolean };

async function openBrowser(url: URL) {
  const child = spawn(join(process.env.SystemRoot!, "System32", "rundll32.exe"),
    ["url.dll,FileProtocolHandler", url.href], { detached: true, windowsHide: true, stdio: "ignore" });
  await once(child, "spawn");
  child.unref();
}

// ログイン待ちと購読は標準入出力の処理から離す。利用者ごとに Auth・Firestore を作り直す。
export function viewer(changed: () => void) {
  const local = process.env.LOCALAPPDATA!;
  const file = join(local, "WorktreeBoard", "firebase", "windows", "reader.json");
  let visible = false, revision = 0;
  let state: SharedBoard["state"] = "未設定";
  let session: AbortController | undefined;
  let reader: ReturnType<typeof observePlaces> | undefined;
  let reconnect: (() => void) | undefined;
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
    clearTimeout(timer);
    timer = undefined;
  }
  async function login(signal: AbortSignal) {
    const settings = target.parse(readFile(file, 4096));
    const config = loginConfig(local);
    if (settings.projectId !== config.app.projectId) throw new Error();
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
      if (result.signInProvider !== "google.com" || result.claims.aud !== settings.projectId ||
          result.claims.sub !== user.uid || !Number.isFinite(at)) throw new Error();
      start = performance.now();
      issued = at;
      if (!force && reader) { notify(); return; }
      pause();
      reader = observePlaces(documents(store), settings.boardId, () => issued + performance.now() - start, notify);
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
    change(action: ReaderAction) {
      if (action === "close") { visible = false; pause(); return; }
      if (action === "logout") stop();
      visible = true;
      if (!session) {
        state = existsSync(file) ? "ログイン前" : "未設定";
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
