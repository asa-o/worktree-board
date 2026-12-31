import { existsSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { deleteApp, initializeApp, setLogLevel } from "firebase/app";
import { GoogleAuthProvider, initializeAuth, signInWithCredential, signOut, type Auth, type Persistence } from "firebase/auth";
import { publish, readFile } from "../activity/files.ts";
import { dpapi, hash } from "../cloud/credentials.ts";
import { databasePath } from "../git/storage.ts";
import type { Connection } from "./connection.ts";

// 同一 Windows ユーザー、同一ボードの単一起動プロセスに限定する。
// Firebase JS SDK の Persistence の内部メソッドは SDK 更新時に再起動試験で照合する。
export function protectedPersistence(base: string, scope: string): Persistence {
  const file = databasePath(join(base, "auth-" + hash(scope) + ".dpapi"), [], false);
  const record = z.strictObject({ scope: z.literal(scope), key: z.string(), value: z.unknown() });
  return class WindowsPersistence {
    static readonly type = "LOCAL" as const;
    readonly type = "LOCAL" as const;
    async _isAvailable() { return true; }
    async _set(key: string, value: unknown) {
      if (!key.startsWith("firebase:authUser:")) return;
      const bytes = Buffer.from(JSON.stringify({ scope, key, value }));
      publish(file, dpapi(bytes, true).toString("base64"));
    }
    async _get(key: string) {
      if (!key.startsWith("firebase:authUser:") || !existsSync(file)) return null;
      try {
        const blob = readFile(file, 128 * 1024);
        if (!blob || typeof blob !== "string") return null;
        const parsed = record.parse(JSON.parse(dpapi(Buffer.from(blob, "base64"), false).toString()));
        return parsed.key === key ? parsed.value : null;
      } catch { return null; }
    }
    async _remove(key: string) {
      if (key.startsWith("firebase:authUser:") && existsSync(file)) publish(file, null);
    }
    _addListener() {}
    _removeListener() {}
  };
}

export function account(config: Connection, login: (signal: AbortSignal) => Promise<string>,
  setup?: (auth: Auth) => void) {
  setLogLevel("silent");
  const scope = JSON.stringify([config.projectId, config.boardId, config.clientId, config.app.appId]);
  const app = initializeApp(config.app, "windows-" + hash(scope + config.base));
  const auth = initializeAuth(app, { persistence: protectedPersistence(config.base, scope) });
  setup?.(auth);
  let epoch = 0;
  let opening: Promise<void> | undefined;
  async function token(signal: AbortSignal, interactive: boolean) {
    const before = epoch;
    await auth.authStateReady();
    signal.throwIfAborted();
    if (before !== epoch) throw new Error();
    if (!auth.currentUser && interactive) {
      opening ??= (async () => {
        const credential = await login(signal);
        signal.throwIfAborted();
        if (before !== epoch) throw new Error();
        await signInWithCredential(auth, GoogleAuthProvider.credential(credential));
        if (before !== epoch || signal.aborted) { await signOut(auth); throw new Error(); }
      })().finally(() => { opening = undefined; });
      await opening;
    }
    const user = auth.currentUser;
    if (!user) return;
    const result = await user.getIdTokenResult();
    signal.throwIfAborted();
    if (epoch !== before || auth.currentUser !== user || !user.emailVerified || result.signInProvider !== "google.com" ||
        result.claims.aud !== config.projectId || result.claims.sub !== user.uid) throw new Error();
    return result.token;
  }
  return {
    app, auth, token,
    async logout() { epoch++; await signOut(auth); },
    async close() { epoch++; await deleteApp(app); },
  };
}
