import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { copyFileSync, mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { createLab, type Lab } from "../src/probe/lab.ts";
import { version, type Places } from "../src/windows/protocol.ts";
import { prepare } from "./performance.ts";

async function measure(lab: Lab, cached: boolean) {
  const runtime = resolve("src-tauri/runtime");
  const start = performance.now();
  const child = spawn(join(runtime, "board-node.exe"), [join(runtime, "core.mjs")],
    { env: lab.env, cwd: lab.cwd, windowsHide: true, timeout: 120000 });
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  let id = 0;
  async function call(op: string) {
    child.stdin.write(JSON.stringify({ version, id: ++id, op, args: {} }) + "\n");
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done);
      const reply = JSON.parse(line.value);
      if (reply.change) continue;
      assert.equal(reply.id, id);
      assert.ok("result" in reply);
      return reply.result;
    }
  }
  try {
    await call("hello");
    const latencies: number[] = [];
    let listMs = 0;
    for (;;) {
      const since = performance.now();
      const board: Places = await call("list_places");
      const now = performance.now();
      if (!listMs && board.rows.length === 104) listMs = Math.round(now - start);
      if (!board.scanning) {
        assert.equal(board.rows.length, 104);
        assert.ok(!board.failed && !board.partial && board.rows.every(r => r.snapshot.changes));
        assert.equal(board.rows.filter(r => r.snapshot.integration.state === "outside").length, 32);
        assert.equal(board.rows.filter(r => r.snapshot.changes?.untracked === 1).length, 20);
        latencies.sort((a, b) => a - b);
        console.log({ cached, listMs, scanMs: Math.round(now - start), requests: latencies.length,
          readP95Ms: Math.round(latencies[Math.ceil(latencies.length * .95) - 1] ?? 0) });
        break;
      }
      latencies.push(now - since);
      await delay(100);
    }
    await call("shutdown");
    assert.equal((await exit)[0], 0);
  } finally { child.kill(); }
}

const lab = createLab();
try {
  const profile = join(lab.env.LOCALAPPDATA, "net.worktree-board.desktop");
  mkdirSync(profile);
  copyFileSync(prepare(lab), join(profile, "board.sqlite.json"));
  await measure(lab, false);
  await measure(lab, true);
} finally { lab.close(); }
