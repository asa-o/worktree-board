import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { createLab } from "../src/probe/lab.ts";

function start(env: NodeJS.ProcessEnv, ...args: string[]) {
  const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "test/resident-runner.ts", ...args],
    { env, timeout: 20000, windowsHide: true });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const done = once(child, "close");
  child.stdin.on("error", () => {});
  return {
    child,
    async read() { return (await lines.next()).value; },
    async close() {
      child.stdin.end();
      assert.equal((await done)[0], 0);
      assert.equal((await lines.next()).done, true);
    },
  };
}

test("T04・T05 常駐の二重起動、ポート競合、親の終了後に同じ保存先で再開", async t => {
  const lab = createLab();
  t.after(lab.close);
  const config = join(lab.data, "登録先.json");
  writeFileSync(config, JSON.stringify({ repositories: [] }));
  const args = ["--local", "--db", join(lab.data, "試験 DB.sqlite"), "--port", "0", "--config", config];
  const app = start(lab.env, ...args);
  assert.equal(await app.read(), "local");
  const second = start(lab.env, ...args);
  assert.equal(await second.read(), "db-busy");
  await second.close();
  const blocker = createServer().listen(0, "127.0.0.1");
  await once(blocker, "listening");
  try {
    const address = blocker.address();
    assert.ok(address && typeof address !== "string");
    const conflict = start(lab.env, "--db", ":memory:", "--port", String(address.port));
    assert.equal(await conflict.read(), "port-busy");
    await conflict.close();
    assert.ok(blocker.listening);
  } finally { blocker.close(); }
  app.child.stdin.end("https://board.example.com/\n");
  assert.equal(await app.read(), "stopped");
  await app.close();
  const again = start(lab.env, ...args);
  assert.equal(await again.read(), "local");
  again.child.stdin.end();
  assert.equal(await again.read(), "stopped");
  await again.close();
});

test("T05 Git を利用できない間は新規 DB を作らず、理由を区別する", async t => {
  const lab = createLab();
  t.after(lab.close);
  const file = join(lab.data, "保留.sqlite");
  const env = { ...lab.env, PATH: lab.data };
  const missing = start(env, "--db", file);
  assert.equal(await missing.read(), "git-missing");
  await missing.close();
  copyFileSync(process.execPath, join(lab.data, process.platform === "win32" ? "git.exe" : "git"));
  const wrong = start(env, "--db", file);
  assert.equal(await wrong.read(), "git-unsupported");
  await wrong.close();
  assert.ok(!existsSync(file));
});

test("T06 既定保存先、未登録、共有設定のあるデバッグ時も親には状態だけを通知", async t => {
  const lab = createLab();
  t.after(lab.close);
  const dir = join(lab.env.LOCALAPPDATA, "WorktreeBoard");
  const target = join(dir, "firebase/production");
  mkdirSync(target, { recursive: true });
  writeFileSync(join(target, "firebase-target.json"), JSON.stringify({ projectId: "fictional-board",
    region: "asia-northeast1", boardDomain: "board.example.com" }));
  let initial: string | undefined;
  for (const local of [true, false, false]) {
    const app = start(lab.env, "--port", "0", ...(local ? ["--local"] : []));
    if (!local) {
      const permits = await app.read();
      assert.ok(permits);
      assert.match(permits, /^permits [1-9]\d{0,4}$/);
      initial ??= permits;
      assert.equal(permits, initial);
    }
    assert.equal(await app.read(), local ? "local" : "ready");
    assert.ok(existsSync(join(dir, "board.sqlite")));
    app.child.stdin.end();
    assert.equal(await app.read(), "stopped");
    await app.close();
  }
});
