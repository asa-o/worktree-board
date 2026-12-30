import { createHash, createPublicKey, randomBytes, sign, verify } from "node:crypto";
import type { ServerResponse } from "node:http";
import {
  answer, challengeMs, digits, hello, isPairing, loopback, pairingMs, protocol, sessionMs, transcript,
  type Challenge, type Failure,
} from "../cloud-contract/browser.ts";
import { permitLimit, serializeKey, type PermissionStore } from "./permissions.ts";

export type Tray = {
  store: PermissionStore;
  connected?: () => void;
  prompt: (request: string, code: string, temporary: boolean) => void;
  list: (port: number, ids: string[]) => void;
};
type Session = {
  id: string; client: string; expires: number; timer: NodeJS.Timeout; responses: Set<ServerResponse>;
};
const random = () => randomBytes(32).toString("base64url");
const failure = (reason: Failure) => ({ reason });
const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest();

export function browserAccess(tray: Tray, site: string, port: number, now = Date.now) {
  const { store } = tray;
  const local = loopback(port);
  const computer = serializeKey(store.key);
  let permits = store.permits;
  let unsaved = false;
  if (store.port !== port) store.save(port, permits);
  const report = () => tray.list(port, permits.map(p => p.id));
  report();
  const sessions = new Map<string, Session>();
  // 各セッションの SSE で照会し、同じ鍵の応答だけをその回に数える。
  let switching: { id: string; waiting: Set<string>; finish: (ok: boolean) => void } | undefined;
  function broadcast(event: string) {
    for (const session of sessions.values()) for (const res of session.responses) {
      if (!res.destroyed && !res.writableEnded && res.getHeader("Content-Type") === "text/event-stream") {
        res.write("event: " + event + "\ndata: " + switching?.id + "\n\n");
      }
    }
  }
  function release() {
    if (switching) broadcast("resume");
    switching = undefined;
  }
  const pending = new Map<string, { value: Challenge; until: number; token: string | undefined }>();
  let decision: { request: string; resolve: (allow: boolean) => void } | undefined;
  let windowEnd = 0, stopped = false;
  let interval = now(), issued = 0, failures = 0;
  function reject(reason: Failure) { failures++; return failure(reason); }
  function close(token: string) {
    const session = sessions.get(token);
    if (!session) return;
    switching?.finish(false);
    sessions.delete(token);
    clearTimeout(session.timer);
    for (const response of session.responses) {
      if (response.writableEnded || response.destroyed) continue;
      if (response.headersSent && response.getHeader("Content-Type") === "text/event-stream") response.end("event: disconnected\ndata: {}\n\n");
      else response.destroy();
    }
  }
  function lookup(token?: string) {
    if (!token) return;
    const session = sessions.get(token);
    if (session && session.expires <= now()) { close(token); return; }
    return session;
  }
  function admit(token: string, response: ServerResponse) {
    const session = lookup(token);
    if (!session) return false;
    session.responses.add(response);
    response.once("close", () => session.responses.delete(response));
    return true;
  }
  function cancelPairing() {
    windowEnd = 0;
    decision?.resolve(false);
    for (const [id, record] of pending) if (isPairing(record.value)) pending.delete(id);
  }
  function start(input: unknown, token?: string) {
    const parsed = hello.safeParse(input);
    if (!parsed.success) return reject("invalid");
    const data = parsed.data;
    if (++issued > 60) return failure("busy");
    for (const [id, record] of pending) if (record.until <= now()) pending.delete(id);
    if (pending.size >= 32) return failure("busy");
    if (data.purpose === "renew") {
      const session = lookup(token);
      if (!session || session.id !== data.permit || session.client !== data.client) return reject("expired");
    } else if (data.purpose === "resume") {
      if (!permits.some(p => p.id === data.permit && p.client === data.client)) return reject("revoked");
    } else {
      if (data.permit !== null) return reject("invalid");
      if (windowEnd <= now()) return reject("closed");
      if (decision || (data.purpose === "pair" && permits.length >= permitLimit)) return failure("busy");
    }
    const value = { ...data, request: random(), permit: data.permit ?? random(), computer };
    const proof = sign("sha256", transcript(value, site, local, "computer"), { key: store.key, dsaEncoding: "ieee-p1363" });
    const result = { ...value, proof: proof.toString("base64url") };
    const until = Math.min(now() + challengeMs, isPairing(data) ? windowEnd : Infinity);
    pending.set(value.request, { value: result, until, token });
    return result;
  }
  async function finish(input: unknown, token: string | undefined, signal: AbortSignal) {
    const parsed = answer.safeParse(input);
    if (!parsed.success) return reject("invalid");
    const record = pending.get(parsed.data.request);
    pending.delete(parsed.data.request);
    if (!record || record.until <= now() || record.token !== token) return reject("expired");
    const { value, until } = record;
    const bytes = (direction: "browser" | "number" | "accepted") => transcript(value, site, local, direction);
    try {
      const key = createPublicKey({ key: Buffer.from(value.client, "base64url"), format: "der", type: "spki" });
      if (key.asymmetricKeyDetails?.namedCurve !== "prime256v1" ||
        !verify("sha256", bytes("browser"), { key, dsaEncoding: "ieee-p1363" }, Buffer.from(parsed.data.proof, "base64url"))) {
        return reject("invalid");
      }
    } catch { return reject("invalid"); }
    if (sessions.size >= 64 && value.purpose !== "renew") return failure("busy");
    if (isPairing(value)) {
      if (decision || signal.aborted) return failure("busy");
      const allowed = await new Promise<boolean>(resolve => {
        const cancel = () => done(false);
        const timer = setTimeout(cancel, Math.max(0, until - now())).unref();
        function done(ok: boolean) {
          clearTimeout(timer);
          signal.removeEventListener("abort", cancel);
          decision = undefined;
          resolve(ok);
        }
        decision = { request: value.request, resolve: done };
        signal.addEventListener("abort", cancel, { once: true });
        tray.prompt(value.request, digits(sha256(bytes("number"))), value.purpose === "once");
      });
      if (until <= now()) return failure("expired");
      if (!allowed || signal.aborted || stopped || windowEnd <= now()) return reject("denied");
      cancelPairing();
      if (value.purpose === "pair") {
        const next = [...permits, { id: value.permit, client: value.client }];
        try { store.save(port, next); } catch { return failure("storage"); }
        permits = next;
        report();
      }
    } else if (value.purpose === "resume" && !permits.some(p => p.id === value.permit)) return failure("revoked");
    const renewing = value.purpose === "renew";
    const current = renewing && lookup(token);
    if (renewing && !current) return failure("expired");
    const secret = current ? token! : random();
    if (current) clearTimeout(current.timer);
    sessions.set(secret, { id: value.permit, client: value.client, expires: now() + sessionMs,
      timer: setTimeout(() => close(secret), sessionMs).unref(), responses: current ? current.responses : new Set() });
    const proof = sign("sha256", bytes("accepted"), { key: store.key, dsaEncoding: "ieee-p1363" }).toString("base64url");
    if (!renewing) tray.connected?.();
    return { token: secret, receipt: { version: protocol, request: value.request, proof } };
  }
  return {
    admit, close,
    switching: () => !!switching,
    prepare(timeout = 5000) {
      for (const [id, record] of pending) if (record.until <= now()) pending.delete(id);
      if (stopped || switching || decision || pending.size ||
        [...sessions.values()].some(s => !permits.some(p => p.id === s.id))) return Promise.resolve(false);
      return new Promise<boolean>(resolve => {
        const timer = setTimeout(() => finish(false), timeout);
        const waiting = new Set(sessions.keys());
        function finish(ok: boolean) {
          clearTimeout(timer);
          if (!ok) release();
          resolve(ok);
        }
        switching = { id: random(), waiting, finish };
        if (!waiting.size) finish(true);
        else broadcast("prepare");
      });
    },
    reply(token: string, id: string, ready: boolean) {
      if (switching?.id !== id || !switching.waiting.delete(token)) return false;
      if (!ready || !switching.waiting.size) switching.finish(ready);
      return true;
    },
    release,
    restart() { broadcast("restart"); switching = undefined; },
    enable() { cancelPairing(); windowEnd = now() + pairingMs; },
    decide(request: string, allow: boolean) { if (decision?.request === request) decision.resolve(allow); },
    revoke(id: string) {
      const next = permits.filter(p => p.id !== id);
      if (next.length === permits.length && !unsaved) return;
      for (const [token, session] of sessions) if (session.id === id) close(token);
      for (const [request, record] of pending) if (record.value.permit === id) pending.delete(request);
      permits = next;
      unsaved = true;
      store.save(port, permits);
      unsaved = false;
      report();
    },
    exchange(step: "start" | "finish", input: unknown, token: string | undefined, signal: AbortSignal) {
      if (switching) return failure("busy");
      if (stopped || (input as { version?: number } | null)?.version !== protocol) return failure("version");
      if (now() - interval >= 60_000) { interval = now(); issued = failures = 0; }
      if (failures >= 16) return failure("busy");
      return step === "start" ? start(input, token) : finish(input, token, signal);
    },
    stop() {
      stopped = true;
      switching?.finish(false);
      cancelPairing();
      pending.clear();
      for (const token of sessions.keys()) close(token);
    },
  };
}
