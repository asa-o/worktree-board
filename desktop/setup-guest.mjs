import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { createInterface } from "node:readline";

assert.equal(import.meta.dirname, "C:\\Tests");
assert.equal(process.env.USERNAME, "BoardProbe");
const root = join(process.env.LOCALAPPDATA, "Worktree Board W1/versions/0.0.1");
assert.equal(process.execPath.toLowerCase(), join(root, "node.exe").toLowerCase());
assert.ok(!existsSync(join(root, "target.json")));
const old = { projectId: "fictional-board", region: "asia-northeast1" };
const bundled = { ...old, boardDomain: "board.example.com" };
const step = phase => writeFileSync("C:/Result/metrics.json", JSON.stringify({ phase }));
let index = 0;
for (const prior of [undefined, old, bundled, { ...old, region: "europe-west1" },
  { ...bundled, projectId: "fictional-another" }, { ...bundled, boardDomain: "different.example.com" }]) {
  const local = join(process.env.LOCALAPPDATA, "setup-probe-" + ++index);
  const dir = join(local, "WorktreeBoard/firebase/production");
  const path = join(dir, "firebase-target.json");
  if (prior) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(path, JSON.stringify(prior), { flag: "wx" });
  }
  const conflict = index > 3;
  let port;
  for (let attempt = 0; attempt < 2; attempt++) {
    const run = "接続先 " + index + " の照合 " + (attempt + 1) + " 回目";
    step(run + "・起動");
    const app = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", "resident.mjs", "--port", "0"], {
      cwd: root, env: { ...process.env, LOCALAPPDATA: local }, windowsHide: true, timeout: 30000, stdio: ["pipe", "pipe", "ignore"],
    });
    const done = once(app, "exit");
    const lines = createInterface({ input: app.stdout })[Symbol.asyncIterator]();
    const read = async () => (await lines.next()).value;
    try {
      if (conflict) {
        assert.equal(await read(), "target-conflict");
        assert.equal(readFileSync(path, "utf8"), JSON.stringify(prior));
        assert.ok(!existsSync(join(local, "WorktreeBoard/board.sqlite")));
      } else {
        const permits = await read();
        if (permits === "startup-failed") step(run + "・保存先と初期化を確認");
        if (permits === "target-conflict") step(run + "・接続先の取り込み失敗");
        assert.match(permits, /^permits [1-9]\d{0,4}$/);
        port ??= permits.split(" ")[1];
        assert.equal(permits, "permits " + port);
        assert.equal(await read(), "ready");
        assert.deepEqual(JSON.parse(readFileSync(path, "utf8")), bundled);
        const origin = "http://127.0.0.1:" + port;
        step(run + "・待ち受け確認");
        const info = await fetch(origin + "/pc/info", {
          method: "POST", headers: { origin, "sec-fetch-site": "same-origin" },
        });
        assert.equal((await info.json()).hosting, "https://board.example.com");
        assert.equal((await fetch(origin + "/api/overview")).status, 401);
        step(run + "・終了");
        app.stdin.end();
        assert.equal(await read(), "stopped");
      }
    } finally {
      app.stdin.end();
      assert.equal((await done)[0], 0);
    }
  }
}
step("完了");
