import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createLab } from "../src/probe/lab.ts";
import type { Operation, Status } from "../src/windows/enrollment.ts";
import type { SharedBoard } from "../src/windows/reader.ts";
import { start } from "./windows-client.ts";

const runtime = resolve(process.env.BOARD_TEST_RUNTIME ?? "src-tauri/runtime");
const exe = join(runtime, "board-node.exe");
const core = join(runtime, "core.mjs");

async function machine(t: TestContext, name: string) {
  const lab = createLab();
  const legacy = join(lab.env.LOCALAPPDATA, "WorktreeBoard/firebase/windows");
  mkdirSync(legacy, { recursive: true });
  writeFileSync(join(legacy, "reader.json"), "旧版だけの設定");
  const launch = () => start(exe, core, { cwd: lab.cwd, env: lab.env, windowsHide: true });
  let client = launch();
  async function close() {
    if (client.child.exitCode === null) {
      await client.call("shutdown");
      assert.equal((await client.exit)[0], 0);
    }
  }
  t.after(async () => { try { await close(); } finally { lab.close(); } });
  let { generation } = await client.call("hello");
  const call = (op: string, args = {}) => client.call(op, { generation, ...args });
  const manage = (operation: Operation): Promise<Status> => call("manage_sharing", { operation });
  const read = (): Promise<SharedBoard> => call("read_shared", { offset: 0 });
  assert.equal((await manage({ action: "status" })).state, "未設定");
  await client.call("change_reader", { generation, action: "login" }, "invalid");
  await call("add_project", { revision: 0, project: { path: lab.main } });
  const board = await client.settled();
  const created = await manage({ action: "setup", name });
  assert.equal(created.ready, true, created.message);
  const exported = await manage({ action: "export", folder: lab.data });
  assert.match(exported.message, /作成しました/);
  const card = JSON.parse(readFileSync(join(lab.data, "WorktreeBoard.peer"), "utf8"));
  assert.deepEqual(Object.keys(card).sort(), ["der", "name", "pc", "v"]);
  assert.equal((await manage({ action: "inspect", folder: lab.data })).candidate, undefined);
  assert.ok(!readFileSync(join(lab.env.LOCALAPPDATA, "net.worktree-board.desktop/direct-v1.dpapi")).includes(card.der));
  return { read, manage, call, folder: lab.data, pc: String(card.pc), fingerprint: created.fingerprint,
    project: board.projects[0]!.id, main: lab.main, settled: () => client.settled(),
    async restart() {
      await close();
      client = launch();
      generation = (await client.call("hello")).generation;
      const board = await client.settled();
      assert.equal(board.rows.length, 2);
      assert.equal(readFileSync(join(legacy, "reader.json"), "utf8"), "旧版だけの設定");
    },
    async share(pc: string, history: boolean) {
      const choices = { text: false, history, projects: [{ project: board.projects[0]!.id, name: "旅の手帳" }] };
      const result = await manage({ action: "save", pc, choices });
      assert.deepEqual(result.peers.find(p => p.pc === pc)?.choices, choices, result.message);
      assert.equal((await manage({ action: "resume" })).enabled, true);
    },
  };
}
type Machine = Awaited<ReturnType<typeof machine>>;
async function pair(a: Machine, b: Machine, expected = b) {
  const server = createServer().listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const { port } = address;
  server.close();
  await once(server, "close");
  async function approve(owner: Machine, peer: Machine, role: "listen" | "dial") {
    const data = await owner.manage({ action: "inspect", folder: peer.folder });
    assert.ok(data.candidate, data.message);
    assert.equal(data.candidate.fingerprint, peer.fingerprint);
    const endpoint = { role, local: "127.0.0.1", remote: "127.0.0.1", port };
    const result = await owner.manage({ action: "approve", token: data.candidate.token, endpoint });
    assert.equal(result.peers.length, data.peers.length + 1, result.message);
    assert.equal(result.peers.at(-1)!.choices.projects.length, 0);
    assert.equal((await owner.manage({ action: "approve", token: data.candidate.token, endpoint })).peers.length, result.peers.length);
    await owner.manage({ action: "connect" });
  }
  await approve(a, expected, "listen");
  await approve(b, a, "dial");
}
async function waitFor(m: Machine, satisfied: (s: SharedBoard) => boolean) {
  const end = Date.now() + 20000;
  while (Date.now() < end) {
    const data = await m.read();
    if (satisfied(data)) return data;
    await delay(150);
  }
  assert.fail("接続待ち " + (await m.manage({ action: "status" })).peers.map(p => p.status + p.reports.join()).join());
}

test("同梱版は旧クラウドへの接続を含まない", () => {
  const assets = resolve("src-tauri/web/assets");
  const scripts = readdirSync(assets).filter(p => p.endsWith(".js")).map(p => join(assets, p));
  assert.ok(scripts.length);
  for (const path of [core, join(runtime, "helper.mjs"), join(runtime, "NOTICE.txt"), ...scripts]) {
    assert.ok(!/firebase|firestore|googleapis\.com|cloudfunctions\.net|windowsApi|boardsV3/i.test(readFileSync(path, "utf8")), path);
  }
});

test("隔離した常駐プロセス同士で一方向・双方向の共有、履歴、再起動、失効を確認する", { timeout: 120000 }, async t => {
  const a = await machine(t, "デスク"), b = await machine(t, "ノート");
  await pair(a, b);
  await waitFor(b, s => s.state === "受信中");
  assert.deepEqual((await a.read()).slots, []);
  await a.share(b.pc, true);
  const row = (await waitFor(b, s => s.slots[0]?.view?.rows.length === 2)).slots[0]!;
  assert.equal(row.pc, a.pc);
  assert.deepEqual((await a.read()).slots, []);
  assert.ok(!JSON.stringify(row).includes(a.main));
  const target = { slot: row.slot, version: row.view!.version, placeId: row.view!.rows[0]!.placeId };
  assert.equal((await b.call("read_shared_detail", target)).placeId, target.placeId);
  assert.equal((await b.call("read_timeline", { ...target, cursor: null })).items[0].kind, "initial");
  const query = { ...target, kind: "worktreeGraph", cursor: null };
  assert.equal((await b.call("read_graph", { query })).page.commits.length, 1);
  await b.share(a.pc, false);
  await waitFor(a, s => s.slots[0]?.view?.rows.length === 2);
  await a.manage({ action: "pause" });
  await waitFor(b, s => s.slots.length === 0);
  assert.equal((await a.read()).slots.length, 1);
  await a.manage({ action: "resume" });
  await waitFor(b, s => !!s.slots[0]?.view);
  await a.restart();
  const restored = await a.manage({ action: "status" });
  assert.ok(restored.active && !restored.enabled);
  assert.equal(restored.fingerprint, a.fingerprint);
  await a.manage({ action: "refresh" });
  await waitFor(a, s => !!s.slots[0]?.view && s.slots[0]?.online);
  await waitFor(b, s => s.slots.length === 0);
  await a.manage({ action: "remove", pc: b.pc });
  assert.deepEqual((await a.read()).slots, []);
  await b.manage({ action: "disconnect" });
  assert.equal((await b.read()).state, "未設定");
});

test("同じアドレスでも別の証明書は拒否し、3台で送信先の分離と中継しないことを確認する", { timeout: 120000 }, async t => {
  const a = await machine(t, "デスク"), b = await machine(t, "ノート"), c = await machine(t, "作業室");
  await pair(a, b, c);
  await a.share(c.pc, false);
  const end = Date.now() + 15000;
  while ((await a.manage({ action: "status" })).peers[0]?.status !== "相手の証明書・版を確認") {
    assert.ok(Date.now() < end, "別の証明書での接続を拒否できません");
    await delay(150);
  }
  assert.deepEqual((await b.read()).slots, []);
  assert.equal((await a.read()).state, "切断");
  await a.manage({ action: "remove", pc: c.pc });
  await b.manage({ action: "remove", pc: a.pc });
  await pair(a, b);
  await pair(a, c);
  await b.share(a.pc, false);
  await waitFor(a, s => s.slots.some(v => v.pc === b.pc && v.view));
  await a.share(c.pc, true);
  const remote = await waitFor(c, s => !!s.slots[0]?.view);
  assert.deepEqual(remote.slots.map(v => v.pc), [a.pc]);
  assert.deepEqual((await b.read()).slots, []);
  await a.share(b.pc, false);
  await waitFor(b, s => !!s.slots[0]?.view);
  const automatic = { automatic: true as const, text: true, history: true, projects: [{ project: a.project, name: "旅の手帳" }] };
  const saved = await a.manage({ action: "save", pc: c.pc, choices: automatic });
  assert.deepEqual(saved.peers.find(p => p.pc === c.pc)?.choices, automatic);
  await a.restart();
  const restored = await a.manage({ action: "status" });
  assert.ok(restored.automaticOnly && restored.enabled);
  await waitFor(b, s => s.state === "受信中" && !s.slots.length);
  await waitFor(c, s => !!s.slots[0]?.online && !!s.slots[0].view);
  const extra = createLab();
  t.after(() => extra.close());
  await a.call("add_project", { revision: 0, project: { path: extra.main, name: "手元の作業", localOnly: true } });
  const added = await a.settled();
  const project = added.projects.find(p => p.name === "手元の作業")!.id;
  assert.equal((await a.manage({ action: "status" })).peers.find(p => p.pc === c.pc)?.choices.projects.length, 1);
  await a.call("edit_project", { revision: added.revision, project, patch: { name: "新しい作業", target: null, localOnly: false } });
  const shared = await waitFor(c, s => s.slots.length === 2 && s.slots.every(v => v.view));
  assert.ok(shared.slots.every(v => v.options.includes("worktreeGraph") && v.fields.includes("next")));
  assert.deepEqual((await b.read()).slots, []);
  await a.manage({ action: "pause" });
  await waitFor(c, s => !s.slots.length);
  await a.manage({ action: "resume" });
  await waitFor(b, s => !!s.slots[0]?.view);
  await waitFor(c, s => s.slots.length === 2);
  await c.manage({ action: "disconnect" });
  assert.equal((await a.read()).slots.find(v => v.pc === b.pc)?.online, true);
});
