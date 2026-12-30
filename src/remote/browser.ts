import { z } from "zod";
import {
  challenge, decode, digits, encode, failure, loopback, protocol, receipt, sessionMs, transcript,
  type Failure, type Hello,
} from "../cloud-contract/browser.ts";
import { summary2 } from "../cloud-contract/view.ts";
import { auth, request } from "./client.ts";
import { endAccess, savePermit, type BrowserPermit } from "./permit.ts";

export interface Desktop {
  uid: string;
  port: number;
  once: boolean;
  saved?: BrowserPermit;
}
export function desktopLink(desktop: Desktop) {
  const origin = loopback(desktop.port);
  return { desktop, origin, src: origin + "/pc", fragment: undefined };
}

export async function checkPermission(signal: AbortSignal, denied: () => void) {
  for (const name of ["loopback-network", "local-network-access"]) {
    const permission = await navigator.permissions?.query({ name: name as PermissionName }).catch(() => null);
    if (!permission) continue;
    if (permission.state === "denied") { denied(); return false; }
    permission.addEventListener("change", () => { if (permission.state === "denied") denied(); }, { signal });
  }
  return true;
}

const algorithm = { name: "ECDSA", namedCurve: "P-256" };
const signing = { name: "ECDSA", hash: "SHA-256" };

async function newKey() {
  const pair = await crypto.subtle.generateKey(algorithm, false, ["sign", "verify"]);
  return { key: pair.privateKey, client: encode(await crypto.subtle.exportKey("spki", pair.publicKey)) };
}

export function authenticate(desktop: Desktop, channel: MessagePort, show: (code: string) => void,
  ready: (value: BrowserPermit) => void, failed: (reason: Failure) => void) {
  const { uid, port, once } = desktop;
  const controller = new AbortController();
  const { signal } = controller;
  const local = loopback(port);
  let permit = desktop.saved;
  let timer = 0, due = 0;
  const current = () => !signal.aborted && auth.currentUser?.uid === uid;
  function close() {
    if (signal.aborted) return;
    controller.abort();
    clearTimeout(timer);
    channel.postMessage("close");
    channel.close();
  }
  function stop(reason: Failure) {
    if (!signal.aborted) { close(); failed(reason); }
  }
  async function receive<T>(input: object, schema: z.ZodType<T>): Promise<T> {
    if (!current()) throw new Error();
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => { stop("offline"); reject(new Error()); }, 35_000);
      const cancel = () => { clearTimeout(timer); reject(new Error()); };
      signal.addEventListener("abort", cancel, { once: true });
      channel.onmessage = ({ data }) => {
        clearTimeout(timer);
        signal.removeEventListener("abort", cancel);
        const result = schema.safeParse(data);
        if (result.success) resolve(result.data);
        else { stop(failure.safeParse(data?.reason).data ?? "invalid"); reject(new Error()); }
      };
      channel.postMessage(input);
    });
  }
  function refresh() {
    if (document.hidden || !due || !current()) return;
    if (Date.now() < due) {
      clearTimeout(timer);
      timer = window.setTimeout(refresh, due - Date.now());
    } else void handshake(true);
  }
  async function handshake(renew: boolean) {
    due = 0;
    try {
      const role = await request("access", undefined, signal);
      if (!z.strictObject({ admin: z.literal(true) }).safeParse(role).success) {
        if (current()) endAccess(uid);
        return stop("denied");
      }
      summary2.parse(await request("v2/summary", undefined, signal));
      if (!current()) return close();
      const { key, client } = permit ?? await newKey();
      const input: Hello = { version: protocol, purpose: renew ? "renew" : permit ? "resume" : once ? "once" : "pair",
        client, nonce: encode(crypto.getRandomValues(new Uint8Array(32))), permit: permit?.id ?? null };
      const reply = await receive(input, challenge);
      if (reply.nonce !== input.nonce || reply.purpose !== input.purpose || reply.client !== client ||
          (permit && (reply.permit !== permit.id || reply.computer !== permit.computer))) return stop("invalid");
      const bytes = (direction: Parameters<typeof transcript>[3]) => transcript(reply, location.origin, local, direction);
      const pc = await crypto.subtle.importKey("spki", decode(reply.computer), algorithm, false, ["verify"]);
      if (!await crypto.subtle.verify(signing, pc, decode(reply.proof), bytes("computer"))) return stop("invalid");
      if (!permit) show(digits(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes("number")))));
      const proof = encode(await crypto.subtle.sign(signing, key, bytes("browser")));
      const accepted = await receive({ version: protocol, request: reply.request, proof }, receipt);
      if (accepted.request !== reply.request || !await crypto.subtle.verify(signing, pc, decode(accepted.proof), bytes("accepted"))) {
        return stop("invalid");
      }
      if (!current()) return close();
      channel.onmessage = ({ data }) => stop(failure.safeParse(data?.reason).data ?? "invalid");
      if (!permit) {
        permit = { key, client, id: reply.permit, computer: reply.computer, port };
        if (!once) {
          try { await savePermit(uid, permit); } catch { return stop("storage"); }
        }
      }
      if (!current()) return close();
      channel.postMessage("activate");
      ready(permit);
      due = Date.now() + sessionMs - 60_000;
      refresh();
    } catch { stop("offline"); }
  }
  document.addEventListener("visibilitychange", refresh, { signal });
  void handshake(false);
  return close;
}
