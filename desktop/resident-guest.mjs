import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { createInterface } from "node:readline";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";

const install = join(process.env.LOCALAPPDATA, "Worktree Board W1");
const app = join(install, "worktree-board.exe");
const test = join(install, "resident-test.exe");
const result = { restarts: 0 };
function step(phase) {
  result.phase = phase;
  writeFileSync("C:/Result/metrics.json", JSON.stringify(result));
}
const opts = { cwd: install, windowsHide: true, timeout: 45000, encoding: "utf8", stdio: "pipe" };
async function waiting(up, limit = 15000) {
  const end = Date.now() + limit;
  while (Date.now() < end) {
    let alive = false;
    try {
      const response = await fetch("http://127.0.0.1:47831/api/overview", { signal: AbortSignal.timeout(500) });
      alive = response.status === 401;
      await response.body.cancel();
    } catch {}
    if (alive === up) return;
    await delay(200);
  }
  throw new Error("起動状態の確認が時間切れです。");
}

// 試験用の同梱 Node.js のうち、今起動した常駐アプリの子だけを調べる。
function children(parent) {
  const output = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "Get-CimInstance Win32_Process -Filter 'Name=''node.exe''' | Where-Object { " +
    "$_.ParentProcessId -eq $env:PROBE_PARENT -and $_.ExecutablePath -eq $env:PROBE_NODE } | ForEach-Object { $_.ProcessId }"],
    { ...opts, env: { ...process.env, PROBE_PARENT: String(parent), PROBE_NODE: process.execPath } });
  return output.trim().split(/\s+/).map(Number).filter(pid => pid > 0);
}
assert.equal(import.meta.dirname, "C:\\Tests");
assert.equal(process.execPath.toLowerCase(), join(install, "versions/0.0.1/node.exe").toLowerCase());
if (process.argv[2] === "--resume") {
  Object.assign(result, JSON.parse(readFileSync("C:/Result/metrics.json", "utf8")));
  await testBrowser(true);
  step("完了");
  process.exit(0);
}
assert.ok(!existsSync(join(process.env.LOCALAPPDATA, "WorktreeBoard/board.sqlite")));
step("ログオン登録・解除と正常終了");
copyFileSync("C:/Input/resident-test.exe", test);
const report = execFileSync(test, ["--ignored", "--exact", "sandbox::resident_in_guest"], opts);
assert.match(report, /1 passed/);
await waiting(false);
step("親の異常終了");
const parent = spawn(app, ["--logon"], { cwd: install, windowsHide: true, stdio: "ignore" });
const closed = once(parent, "exit");
try {
  await waiting(true);
  assert.equal(children(parent.pid).length, 1);
} finally {
  parent.kill();
  await closed;
}
await waiting(false);
assert.equal(children(parent.pid).length, 0);
step("トレイ常駐と二重起動");
const instance = spawn(app, ["--logon"], { cwd: install, windowsHide: true, stdio: "ignore" });
const done = once(instance, "exit");
try {
  await waiting(true);
  execFileSync(app, ["--logon"], opts);
  assert.equal(instance.exitCode, null);
  const ids = children(instance.pid);
  result.writers = ids.length;
  assert.equal(ids.length, 1);
  step("子の異常終了と再起動");
  for (let i = 0; i < 4; i++) {
    const pids = children(instance.pid);
    assert.equal(pids.length, 1);
    process.kill(pids[0]);
    await waiting(false);
    if (i === 3) break;
    await waiting(true);
    result.restarts++;
    step("子の異常終了と再起動");
  }
  await delay(6000);
  assert.equal(children(instance.pid).length, 0);
  assert.equal(instance.exitCode, null);
} finally {
  instance.kill();
  await done;
}
// 実際にインストールした子と専用パイプで往復する。ブラウザと承認操作だけ試験入力にする。
step("ブラウザ許可と子の再起動");
const config = join(process.env.LOCALAPPDATA, "WorktreeBoard/firebase/production");
mkdirSync(config, { recursive: true });
writeFileSync(join(config, "firebase-target.json"), JSON.stringify({
  projectId: "fictional-board", region: "asia-northeast1", boardDomain: "board.example.com",
}), { flag: "wx" });
await testBrowser(false);
step("初回許可を保存");

async function testBrowser(resume) {
  // ブラウザの代役用の一時鍵は VM 内の試験ユーザーだけが使用する。共有フォルダーには出さない。
  const file = join(process.env.LOCALAPPDATA, "probe-client.json");
  // 同じデスクトップからの起動ではログオン SID を共有する場合がある。
  // 試験プロセス自身の TOKEN_STATISTICS.AuthenticationId を VM 内でだけ照合する。
  const measure = [
    "$ErrorActionPreference='Stop'",
    "Add-Type -Namespace Probe -Name Session -MemberDefinition '" +
      '[System.Runtime.InteropServices.DllImport("advapi32.dll")] ' +
      "public static extern bool GetTokenInformation(System.IntPtr h,int kind,[System.Runtime.InteropServices.Out] byte[] data,int size,out int used);'",
    "$identity=[System.Security.Principal.WindowsIdentity]::GetCurrent()",
    "$data=New-Object byte[] 128", "$used=0",
    "if(![Probe.Session]::GetTokenInformation($identity.Token,10,$data,$data.Length,[ref]$used) -or $used -lt 16){exit 1}",
    "[BitConverter]::ToUInt64($data,8)",
  ].join(";");
  const logon = createHash("sha256").update(execFileSync("powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", measure], opts)).digest("hex");
  const saved = resume ? JSON.parse(readFileSync(file, "utf8")) : null;
  if (resume) {
    step("ログオン識別子の比較");
    assert.ok(logon !== saved.logon);
    step("別のログオンセッションで許可を再利用");
  }
  const key = resume ? createPrivateKey(saved.key) : generateKeyPairSync("ec", { namedCurve: "prime256v1" }).privateKey;
  const client = createPublicKey(key).export({ format: "der", type: "spki" }).toString("base64url");
  const local = "http://127.0.0.1:47831";
  const send = async (phase, input) => {
    const response = await fetch(local + "/pc/" + phase, {
      method: "POST", headers: { "Content-Type": "application/json", Origin: local, "Sec-Fetch-Site": "same-origin" },
      body: JSON.stringify(input), signal: AbortSignal.timeout(12000),
    });
    assert.equal(response.status, 200);
    return response.json();
  };
  let permit = saved?.permit ?? null, computer = saved?.computer, old = saved?.old;
  const allowed = async token => {
    const reply = await fetch(local + "/api/diagnostics", { headers: { authorization: "Bearer " + token } });
    await reply.body.cancel();
    return reply.status;
  };
  const purpose = resume ? "resume" : "pair";
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "resident.mjs"],
    { cwd: join(install, "versions/0.0.1"), stdio: ["pipe", "pipe", "ignore"], windowsHide: true, timeout: 45000 });
  const closed = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const next = async () => (await lines.next()).value;
  try {
    step(resume ? "許可の再読込" : "未許可の確認");
    assert.equal(await next(), "permits 47831" + (permit ? " " + permit : ""));
    assert.equal(await next(), "ready");
    if (old) {
      step("以前のセッションを拒否");
      assert.equal(await allowed(old), 401);
    }
    const nonce = randomBytes(32).toString("base64url");
    const input = { version: 1, purpose, nonce, client, permit };
    if (!permit) {
      assert.equal((await send("start", input)).reason, "closed");
      child.stdin.write("setup\n");
      await delay(300);
    }
    step(resume ? "再接続の照合" : "初回の照合");
    const challenge = await send("start", input);
    computer ??= challenge.computer;
    assert.ok(computer && computer === challenge.computer);
    permit ??= challenge.permit;
    assert.equal(permit, challenge.permit);
    const request = challenge.request;
    const bytes = direction => Buffer.from(JSON.stringify(["WorktreeBoard", purpose, direction, 1,
      "https://board.example.com", local, permit, client, computer, nonce, request]));
    const proof = sign("sha256", bytes("browser"), { key, dsaEncoding: "ieee-p1363" }).toString("base64url");
    const reply = send("finish", { version: 1, proof, request });
    if (purpose === "pair") {
      const code = String(createHash("sha256").update(bytes("number")).digest().readUInt32BE() % 1000000).padStart(6, "0");
      assert.equal(await next(), ["confirm", request, code, "pair"].join(" "));
      child.stdin.write("allow " + request + "\n");
      assert.equal(await next(), "permits 47831 " + permit);
    }
    step("セッション発行");
    old = (await reply).token;
    assert.equal(await allowed(old), 200);
    if (!resume) {
      writeFileSync(file, JSON.stringify({ logon, permit, computer, old, key: key.export({ format: "pem", type: "pkcs8" }) }), { flag: "wx" });
    } else {
      step("許可を取消");
      child.stdin.write("revoke " + permit + "\n");
      step(resume ? "許可の再読込" : "未許可の確認");
    assert.equal(await next(), "permits 47831");
      assert.equal(await allowed(old), 401);
    }
  } finally {
    child.stdin.end();
    assert.equal((await closed)[0], 0);
  }
}
