import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { GoogleAuthProvider, signInWithCredential } from "firebase/auth";
import { checkHosts } from "../firebase/test/demo.ts";
import { database, hash } from "../firebase/functions/src/core.ts";
import { windowsHandler } from "../firebase/functions/src/windows-api.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { dpapi } from "../src/cloud/credentials.ts";
import { connection, RemoteFailure, type Api } from "../src/windows/connection.ts";
import { sharingController, type Operation } from "../src/windows/enrollment.ts";
import { client } from "../src/windows/probe/client.ts";
import { documents, observePlaces } from "../src/windows/reader.ts";
import { gitLab } from "./git-lab.ts";

function configure(local: string, boardId: string, code: string) {
  const projectId = "fictional-board";
  const base = join(local, "WorktreeBoard/firebase");
  const prod = join(base, "production"), windows = join(base, "windows");
  for (const folder of [prod, windows]) mkdirSync(folder, { recursive: true });
  writeFileSync(join(prod, "firebase-target.json"), JSON.stringify({ projectId, region: "asia-northeast1" }));
  writeFileSync(join(prod, "firebase-web.json"), JSON.stringify({ projectId, authDomain: projectId + ".firebaseapp.com",
    appId: "1:123456:web:abcd", messagingSenderId: "123456", apiKey: "fictional", vapidPublicKey: "" }));
  writeFileSync(join(windows, "google-desktop.json"), JSON.stringify({ installed: { project_id: projectId,
    client_id: "123456-example.apps.googleusercontent.com", client_secret: "fixture",
    token_uri: "https://oauth2.googleapis.com/token", redirect_uris: ["http://localhost"] } }));
  writeFileSync(join(windows, "reader.json"), JSON.stringify({ v: 3, projectId, boardId }));
  writeFileSync(join(windows, "bootstrap.dpapi"), dpapi(Buffer.from(code), true));
}

async function until(condition: () => boolean, label: () => string) {
  for (let i = 0; i < 400 && !condition(); i++) await delay(50);
  assert.ok(condition(), label());
}

test("T09〜T12 2台の端末で接続設定を移し、本人確認・承認・常駐送信・再起動・全 PC を通す", async t => {
  checkHosts();
  const first = gitLab(t), second = gitLab(t);
  const viewer = client("enrollment");
  const boardId = randomUUID(), sub = randomUUID(), code = "b".repeat(43);
  const root = database().doc("boardsV3/" + boardId);
  const { user } = await signInWithCredential(viewer.auth, GoogleAuthProvider.credential(JSON.stringify({
    sub, email: sub + "@example.invalid", email_verified: true,
  })));
  const old = process.env.BOARD_OWNER_UID;
  process.env.BOARD_OWNER_UID = user.uid;
  await Promise.all([
    root.set({ enabled: true, ownerUid: user.uid, first: true, bootstrap: hash(code), v: 3, revision: 1, matchKey: "k".repeat(43) }),
    root.collection("members").doc(user.uid).set({ enabled: true, role: "owner", expiresAt: new Date(Date.now() + 900000) }),
    root.collection("directory").doc("current").set({ v: 3, revision: 1, slots: [] }),
  ]);
  // 通信とブラウザだけ差し替え、本番と同じハンドラに Auth エミュレータの ID トークンを渡す。
  let answered = false;
  const api: Api = async (action, token) => {
    const rawBody = Buffer.from(JSON.stringify({ boardId, action }));
    let status = 200, value: unknown;
    const req = { method: "POST", path: "/", get: (k: string) => k === "Authorization" && token ? "Bearer " + token : undefined,
      is: () => true, rawBody, body: JSON.parse(rawBody.toString()) };
    const res = { set() {}, status(v: number) { status = v; return this; }, json(v: unknown) { value = JSON.parse(JSON.stringify(v)); } };
    await windowsHandler(req as never, res as never);
    if (status !== 200) throw new RemoteFailure(status);
    if (action.op === "answer") answered = true;
    return value;
  };
  async function pc(lab: typeof first, name: string) {
    const file = join(lab.data, "board.sqlite");
    writeFileSync(file, "");
    lab.git(lab.main, "remote", "add", "origin", "https://github.com/example/fictional.git");
    const config = settings();
    config.save(lab.configs({}));
    const service = boardService(lab.db, config, lab.run);
    await service.rescan({});
    const project = service.confirmed().projects[0]!.id;
    const choices = { name, text: false, history: false, projects: [{ project, name: "旅行" }] };
    const start = () => sharingController(file, lab.db, service, lab.run, () => user.getIdToken(), () => {},
      lab.env.LOCALAPPDATA, (...args) => ({ ...connection(...args), api }));
    let c = start();
    service.changes.on("change", (ids?: string[]) => c.change(ids));
    const label = () => [name, c.status().message, c.status().state, c.status().reports[0]?.state].join(" ");
    return {
      choices, state: () => c.status(), command: (op: Operation) => c.command(op),
      async run(op: Operation) {
        c.command(op);
        await until(() => !c.status().busy, label);
        return c.status();
      },
      sent: () => until(() => c.status().reports[0]?.state === "確定", label),
      async edit() {
        lab.commit(lab.main, "list.txt", "持ち物");
        await service.rescan({});
      },
      restart() { c.close(); c = start(); },
      async close() { c.close(); await service.close(); },
    };
  }
  configure(first.env.LOCALAPPDATA, boardId, code);
  const a = await pc(first, "作業室"), b = await pc(second, "ノート");
  const reader = observePlaces(documents(viewer.db), boardId, Date.now, () => {});
  try {
    const login = await a.run({ action: "login" });
    assert.ok(login.authorized && login.first, login.message);
    const begin = await a.run({ action: "begin", choices: a.choices });
    assert.ok(begin.draft?.approved, begin.message);
    assert.ok((await a.run({ action: "finish" })).enabled);
    await a.sent();
    assert.equal(b.state().ready, false);
    const folder = first.data;
    assert.throws(() => a.command({ action: "export", folder }));
    await a.run({ action: "login" });
    const key = a.command({ action: "export", folder }).transferKey!;
    assert.ok(key && !a.state().transferKey);
    assert.throws(() => a.command({ action: "export", folder }));
    assert.ok(!readFileSync(join(folder, "WorktreeBoard.wtb")).includes(boardId));
    assert.throws(() => b.command({ action: "import", folder, code: "0".repeat(32) }));
    assert.ok(b.command({ action: "import", folder, code: key }).ready);
    assert.ok(!(await b.run({ action: "login" })).first);
    const request = await b.run({ action: "begin", choices: { ...b.choices, history: true } });
    assert.equal(request.draft?.approved, false, request.message);
    assert.ok(!(await b.run({ action: "finish" })).registered);
    const ticket = request.draft!.ticket;
    assert.equal((await a.run({ action: "refresh" })).pending[0]?.ticket, ticket);
    await a.run({ action: "approve", ticket });
    assert.ok((await b.run({ action: "finish" })).enabled);
    await b.sent();
    const visible = () => reader.current().slots.filter(s => s.online && s.view?.rows.length);
    await until(() => visible().length === 2, () => "2台とも全 PC に表示");
    assert.equal(visible()[0]!.group, visible()[1]!.group);
    assert.notEqual(visible()[0]!.pc, visible()[1]!.pc);
    const desktop = () => visible().find(s => s.name === "作業室")?.view?.version;
    const before = desktop();
    await a.edit();
    const notebook = visible().find(s => s.name === "ノート")!;
    const query = { slot: notebook.slot, version: notebook.view!.version, kind: "projectGraph" as const, placeId: null, cursor: null };
    const result = await api({ op: "graph", query }, await user.getIdToken());
    assert.ok(result && typeof result === "object" && "status" in result && result.status === "pending");
    await until(() => answered && !!desktop() && desktop() !== before, () => "変更の再送と別 PC の履歴応答");
    assert.ok((await reader.readGraph(query)).page.commits.length > 0);
    assert.doesNotMatch(JSON.stringify(b.state()), /secret|matchKey|bootstrap|clientId|transferKey/);
    assert.ok(!(await b.run({ action: "pause" })).enabled);
    b.restart();
    assert.ok(b.state().registered && !b.state().enabled);
    await b.run({ action: "resume" });
    await b.sent();
    a.restart();
    await a.sent();
  } finally {
    if (old === undefined) delete process.env.BOARD_OWNER_UID;
    else process.env.BOARD_OWNER_UID = old;
    reader.close();
    await Promise.all([a.close(), b.close(), viewer.close()]);
  }
});
