// 次期 Windows 版の方式検討用。製品の起動経路には含めず、ループバックだけで試す。
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomUUID, X509Certificate } from "node:crypto";
import { once } from "node:events";
import { readFileSync } from "node:fs";
import { buffer } from "node:stream/consumers";
import { test, type TestContext } from "node:test";
import { connect, createServer, type TLSSocket } from "node:tls";
import { access, decodeSnapshot, scope } from "../src/cloud-contract/windows.ts";

// 試験用の自己署名証明書と鍵をプロセス間のパイプだけで渡す。証明書ストアへの登録は不要。
function certificates() {
  const result = spawnSync("pwsh.exe", ["-NoProfile", "-NonInteractive", "-Command", `
    $ErrorActionPreference = 'Stop'
    'desk', 'laptop', 'other' | ForEach-Object {
      $key = [Security.Cryptography.ECDsa]::Create()
      $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new(
        "CN=$_.invalid", $key, [Security.Cryptography.HashAlgorithmName]::SHA256)
      $names = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
      $names.AddDnsName("$_.invalid")
      $request.CertificateExtensions.Add($names.Build())
      $now = [DateTimeOffset]::UtcNow
      $cert = $request.CreateSelfSigned($now.AddMinutes(-1), $now.AddMinutes(10))
      @{cert = $cert.ExportCertificatePem(); key = $key.ExportPkcs8PrivateKeyPem()}
      $cert.Dispose()
      $key.Dispose()
    } | ConvertTo-Json -Compress
  `], { windowsHide: true, timeout: 10000, encoding: "utf8" });
  if (result.status !== 0) throw new Error("試験用証明書を作成できません。PowerShell 7.4 以降を確認してください。");
  type Identity = { cert: string; key: string };
  try { return JSON.parse(result.stdout) as [Identity, Identity, Identity]; }
  catch { throw new Error("試験用証明書を読み取れません。"); }
}

const [desk, laptop, other] = certificates();
const host = "127.0.0.1";
const tls = { minVersion: "TLSv1.3", rejectUnauthorized: true } as const;

async function pair(t: TestContext) {
  const server = createServer({ ...tls, ...desk, ca: laptop.cert, requestCert: true, handshakeTimeout: 3000 });
  const accepted: TLSSocket[] = [];
  server.on("secureConnection", socket => accepted.push(socket));
  server.listen(0, host);
  await once(server, "listening");
  t.after(() => {
    for (const socket of accepted) socket.destroy();
    server.close();
  });
  const address = server.address();
  assert.ok(address && typeof address === "object" && address.address === host);
  const { port } = address;
  function dial(identity = laptop, trusted = desk) {
    const options = { ...tls, ...identity, ca: trusted.cert, host, localAddress: host, port, servername: "desk.invalid" };
    const socket = connect(options);
    t.after(() => { socket.destroy(); });
    return socket;
  }
  return { server, accepted, dial };
}

function verify(socket: TLSSocket, expected: string) {
  assert.equal(socket.localAddress, host);
  assert.equal(socket.remoteAddress, host);
  assert.equal(socket.authorized, true);
  assert.equal(socket.isSessionReused(), false);
  assert.equal(socket.getProtocol(), "TLSv1.3");
  assert.equal(socket.getPeerCertificate().fingerprint256, new X509Certificate(expected).fingerprint256);
}

test("直接通信の試作　相互認証した1本の接続で両方の一覧を交換し、別 PC の名義を拒否する", { timeout: 8000 }, async t => {
  const { server, dial } = await pair(t);
  const incoming = once(server, "secureConnection");
  const client = dial();
  await once(client, "secureConnect");
  const [peer] = await incoming;
  verify(client, desk.cert);
  verify(peer, laptop.cert);

  const sample = JSON.parse(readFileSync(new URL("../docs/windows-reader-v3.json", import.meta.url), "utf8"));
  const boardId = randomUUID();
  const first = access.strip().parse({ boardId, ...sample.directory.slots[0] });
  const second = { ...first, pc: randomUUID(), slot: randomUUID() };
  const body = (grant: typeof first) => Buffer.from(JSON.stringify({
    ...scope.strip().parse(grant), v: 3, kind: "snapshot", seq: 1, capturedAt: sample.view.capturedAt,
    quality: "complete", rows: sample.view.rows, details: sample.detail.details,
  }));
  // 試作は片方向につき既知の1件だけ。TCP の分割位置に依存しないよう双方の終端まで読む。
  const received = Promise.all([buffer(client), buffer(peer)]);
  peer.end(body(first));
  client.end(body(second));
  const [fromDesk, fromLaptop] = await received;
  assert.deepEqual(decodeSnapshot(fromDesk, first)?.rows, sample.view.rows);
  assert.deepEqual(decodeSnapshot(fromLaptop, second)?.details, sample.detail.details);
  assert.equal(decodeSnapshot(fromLaptop, { ...second, pc: first.pc }), null);
});

test("直接通信の試作　待受側は未登録の証明書を拒否し、一覧を返さない", { timeout: 8000 }, async t => {
  const { server, accepted, dial } = await pair(t);
  const denied = once(server, "tlsClientError");
  const client = dial(other);
  let bytes = 0;
  client.on("data", chunk => { bytes += chunk.length; });
  client.on("error", () => { /* TLS の拒否は待受側で検査する。 */ });
  await Promise.all([denied, new Promise<void>(resolve => client.once("close", () => resolve()))]);
  assert.equal(accepted.length, 0);
  assert.equal(bytes, 0);
});

test("直接通信の試作　接続側も登録した証明書と違う相手を拒否する", { timeout: 8000 }, async t => {
  const { accepted, dial } = await pair(t);
  const client = dial(laptop, other);
  await assert.rejects(once(client, "secureConnect"), { code: "DEPTH_ZERO_SELF_SIGNED_CERT" });
  assert.equal(accepted.length, 0);
});
