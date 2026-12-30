import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, writeFileSync } from "node:fs";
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
  step("完了");
} finally {
  instance.kill();
  await done;
}
