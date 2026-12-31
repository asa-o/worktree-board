import assert from "node:assert/strict";
import { spawn, type SpawnOptionsWithoutStdio } from "node:child_process";
import { once } from "node:events";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { version, type Change, type Places } from "../src/windows/protocol.ts";

export function message(id: number, op: string, args = {}) {
  return JSON.stringify({ version, id, op, args }) + "\n";
}

export function start(exe: string, core: string, options: SpawnOptionsWithoutStdio) {
  const child = spawn(exe, [core], options);
  const exit = once(child, "exit");
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const events: Change[] = [];
  let next = 0;
  const call = async (op: string, args = {}, error?: string) => {
    const id = ++next;
    child.stdin.write(message(id, op, args));
    for (;;) {
      const line = await lines.next();
      assert.ok(!line.done);
      const reply = JSON.parse(line.value);
      assert.equal(reply.version, version);
      if (!reply.change) {
        assert.equal(reply.id, id);
        assert.equal(reply.error, error, op);
        return reply.result;
      }
      assert.equal(reply.change.sequence, events.length + 1);
      assert.deepEqual(Object.keys(reply.change).sort(), ["generation", "ids", "sequence"]);
      events.push(reply.change);
    }
  };
  async function settled(history = false): Promise<Places> {
    for (;;) {
      const board: Places = await call("list_places", { history });
      if (!board.scanning) return board;
      await delay(60);
    }
  }
  return { child, exit, call, events, settled };
}
