import { spawn, spawnSync } from "node:child_process";
import { createPrivateKey, randomUUID, X509Certificate } from "node:crypto";
import { join } from "node:path";
import { Duplex } from "node:stream";
import { connect, createServer, type TLSSocket } from "node:tls";
import { z } from "zod";
import { id } from "../cloud-contract/sync.ts";

const ip = z.ipv4().refine(value => {
  const [a, b] = value.split(".").map(Number);
  return a === 10 || a === 172 && b! >= 16 && b! <= 31 || a === 192 && b === 168 ||
    a === 100 && b! >= 64 && b! <= 127 || value === "127.0.0.1";
});
export const endpoint = z.strictObject({
  local: ip, remote: ip, port: z.int().min(1024).max(65535), role: z.enum(["dial", "listen"]),
}).refine(p => p.local === "127.0.0.1" ? p.remote === p.local : p.remote !== "127.0.0.1" && p.local !== p.remote);
export type Endpoint = z.infer<typeof endpoint>;
export const certificate = z.strictObject({ pc: id, der: z.base64().max(4096) });
export type Certificate = z.infer<typeof certificate>;
export const identity = certificate.extend({ key: z.base64().max(4096) });
export type Identity = z.infer<typeof identity>;
export const route = z.string().regex(/^(loopback|[a-f0-9-]{36}\/[a-f0-9-]{36}\/\d{1,10}\/\d{1,10}\/\d{1,10})$/);

function helper() { return join(import.meta.dirname, "board-link.exe"); }
function query(input: string) {
  const result = spawnSync(helper(), [], { input: input + "\n", windowsHide: true, timeout: 6000, maxBuffer: 16384 });
  if (result.status !== 0) throw new Error("通信の準備に失敗しました。");
  return result.stdout.toString("ascii").trim();
}
export function resolveRoute(target: Endpoint) {
  return route.parse(query(target.local + "|" + target.remote));
}
export function inspect(c: Certificate) {
  const cert = new X509Certificate(Buffer.from(c.der, "base64"));
  if (cert.raw.toString("base64") !== c.der || cert.ca || !cert.checkHost(c.pc + ".invalid", { wildcards: false }) ||
      !cert.verify(cert.publicKey) || cert.validFromDate.getTime() > Date.now() || cert.validToDate.getTime() <= Date.now()) {
    throw new Error("端末の証明書を確認してください。");
  }
  return cert;
}
function privateKey(owner: Identity) {
  return createPrivateKey({ key: Buffer.from(owner.key, "base64"), format: "der", type: "pkcs8" });
}
export function generate() {
  const pc = randomUUID();
  const [der, key] = query(pc).split(/\r?\n/);
  const owner = identity.parse({ pc, der, key });
  if (!inspect(owner).checkPrivateKey(privateKey(owner))) throw new Error();
  return owner;
}

// 接続ごとに新しい TLS コンテキスト。リスナーを Node 側で開かず、経路固定済みのパイプだけを使う。
export function link(owner: Identity, peer: Certificate, target: Endpoint, binding: string,
  status: (state: string) => void, ready: (socket: TLSSocket) => void, ended: (reason: string) => void) {
  const own = inspect(owner), remote = inspect(peer);
  const options = { minVersion: "TLSv1.3" as const, cert: own.toString(), ca: remote.toString(), rejectUnauthorized: true,
    key: privateKey(owner).export({ format: "pem", type: "pkcs8" }), ALPNProtocols: ["worktree-board/1"] };
  const child = spawn(helper(), [], { windowsHide: true, stdio: "pipe" });
  let reason = "経路・ポートを確認", stopped = false;
  let stream: Duplex | undefined, socket: TLSSocket | undefined;
  let timer: NodeJS.Timeout | undefined;
  function close() {
    if (stopped) return;
    stopped = true;
    clearTimeout(timer);
    socket?.destroy();
    stream?.destroy();
    child.kill();
    ended(reason);
  }
  function connected(tls: TLSSocket) {
    if (stopped || !tls.authorized || tls.isSessionReused() || tls.alpnProtocol !== "worktree-board/1" ||
        tls.getPeerCertificate().fingerprint256 !== remote.fingerprint256) {
      tls.destroy();
      close();
      return;
    }
    socket = tls;
    clearTimeout(timer);
    timer = setTimeout(close, Math.min(86400000, own.validToDate.getTime() - Date.now(), remote.validToDate.getTime() - Date.now()));
    tls.on("error", close).once("close", close).once("end", close);
    reason = "再接続待ち";
    ready(tls);
  }
  function handshake() {
    if (stream || stopped) return;
    reason = "相手の証明書・版を確認";
    clearTimeout(timer);
    timer = setTimeout(close, 8000);
    stream = Duplex.from({ readable: child.stdout, writable: child.stdin });
    stream.on("error", close).once("close", close);
    if (target.role === "dial") {
      const client = connect({ ...options, socket: stream, servername: peer.pc + ".invalid" });
      socket = client;
      client.on("error", close).once("secureConnect", () => connected(client));
    } else {
      const server = createServer({ ...options, requestCert: true }, connected);
      server.on("tlsClientError", close);
      server.emit("connection", stream);
    }
  }
  timer = setTimeout(close, 10000);
  child.once("error", close).once("exit", close);
  child.stdin.on("error", close);
  child.stdout.on("error", close);
  let pending = "";
  child.stderr.on("data", part => {
    if (stopped) return;
    const lines = (pending + part.toString()).split("\n");
    pending = lines.pop()!;
    for (const line of lines) {
      if (line.trim() === "waiting") { clearTimeout(timer); status("接続待ち"); }
      else if (line.trim() === "ready") {
        try { handshake(); } catch { close(); }
      } else close();
    }
  });
  child.stdin.write([target.local, target.remote, binding, target.role, target.port, process.pid].join("|") + "\n");
  return close;
}
