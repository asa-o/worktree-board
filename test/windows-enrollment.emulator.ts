import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import os from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test } from "node:test";
import { connectAuthEmulator, GoogleAuthProvider, signInWithCredential } from "firebase/auth";
import { doc, getDocFromServer } from "firebase/firestore";
import { checkHosts, auth as authUrl } from "../firebase/test/demo.ts";
import { demo } from "../src/cloud-contract/environment.ts";
import { account } from "../src/windows/account.ts";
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

for (const separate of [false, true]) test(`T09〜T12 ${separate ? "別" : "同一"}アカウントの2台で設定転送・承認・常駐送信・再起動・全 PC を通す`, async t => {
  checkHosts();
  const first = gitLab(t), second = gitLab(t);
  const viewer = client("enrollment");
  const boardId = randomUUID(), sub = randomUUID(), code = "b".repeat(43);
  const root = database().doc("boardsV3/" + boardId);
  const { user } = await signInWithCredential(viewer.auth, GoogleAuthProvider.credential(JSON.stringify({
    sub, email: sub + "@example.invalid", email_verified: true,
  })));
  const other = separate ? randomUUID() : sub;
  const email = other + "@example.invalid";
  const remote = client("remote");
  const guest = (await signInWithCredential(remote.auth, GoogleAuthProvider.credential(JSON.stringify({
    sub: other, email, email_verified: true,
  })))).user;
  assert.equal(guest.uid !== user.uid, separate);
  const directory = () => getDocFromServer(doc(remote.db, root.path + "/directory/current"));
  const old = process.env.BOARD_OWNER_UID;
  process.env.BOARD_OWNER_UID = user.uid;
  await Promise.all([
    root.set({ enabled: true, ownerUid: user.uid, first: true, bootstrap: hash(code), v: 3, revision: 1, matchKey: "k".repeat(43) }),
    root.collection("members").doc(user.uid).set({ enabled: true, role: "owner", expiresAt: new Date(Date.now() + 900000) }),
    root.collection("directory").doc("current").set({ v: 3, revision: 1, slots: [] }),
  ]);
  // 通信とブラウザだけ差し替え、本番と同じハンドラに Auth エミュレータの ID トークンを渡す。
  let answered = false;
  let submissions = 0;
  const api: Api = async (action, token) => {
    const rawBody = Buffer.from(JSON.stringify({ boardId, action }));
    let status = 200, value: unknown;
    const req = { method: "POST", path: "/", get: (k: string) => k === "Authorization" && token ? "Bearer " + token : undefined,
      is: () => true, rawBody, body: JSON.parse(rawBody.toString()) };
    const res = { set() {}, status(v: number) { status = v; return this; }, json(v: unknown) { value = JSON.parse(JSON.stringify(v)); } };
    await windowsHandler(req as never, res as never);
    if (status !== 200) throw new RemoteFailure(status);
    if (action.op === "answer") answered = true;
    if (action.op === "submit") submissions++;
    return value;
  };
  async function pc(lab: typeof first, name: string, subject = sub) {
    const file = join(lab.data, "board.sqlite");
    writeFileSync(file, "");
    lab.git(lab.main, "remote", "add", "origin", "https://github.com/example/fictional.git");
    const config = settings();
    config.save(lab.configs({}));
    const service = boardService(lab.db, config, lab.run);
    await service.rescan({});
    const project = service.confirmed().projects[0]!.id;
    const choices = { name, text: false, history: false, projects: [{ project, name: "旅行" }] };
    let prompts = 0;
    let owner: ReturnType<typeof account> | undefined;
    const start = () => sharingController(file, lab.db, service, lab.run, async (signal, interactive) => {
      const config = connection(lab.env.LOCALAPPDATA);
      owner ??= account({ ...config, projectId: demo, app: { ...config.app, projectId: demo, apiKey: "demo-only" } },
        async () => {
          prompts++;
          return JSON.stringify({ sub: subject, email: subject + "@example.invalid", email_verified: true });
        }, auth => connectAuthEmulator(auth, authUrl, { disableWarnings: true }));
      return owner.token(signal, interactive);
    }, () => {}, lab.env.LOCALAPPDATA, (...args) => ({ ...connection(...args), api }), async () => owner?.logout());
    let c = start();
    service.changes.on("change", (ids?: string[]) => c.change(ids));
    const label = () => [name, c.status().message, c.status().state, c.status().reports[0]?.state].join(" ");
    return {
      choices, state: () => c.status(), device: () => c.device(), command: (op: Operation) => c.command(op), prompts: () => prompts,
      async run(op: Operation) {
        await until(() => !c.status().busy, label);
        await c.command(op);
        await until(() => !c.status().busy, label);
        return c.status();
      },
      sent: () => until(() => c.status().reports[0]?.state === "確定", label),
      async edit() {
        lab.commit(lab.main, "list.txt", "持ち物");
        await service.rescan({});
      },
      async add() {
        const path = join(lab.root, "追加");
        mkdirSync(path);
        lab.git(path, "init", "--quiet", "--initial-branch=main", "--template=");
        lab.commit(path, "readme.txt", "追加");
        await service.configure(null, { path, target: "main", localOnly: true });
        assert.equal(c.status().choices?.projects.length, 1);
        const extra = service.confirmed().projects.find(p => p.path === path)!;
        await service.configure(extra.id, { localOnly: false });
        await until(() => c.status().reports.length === 2 && c.status().reports.every(r => r.state === "確定"), label);
      },
      async restart() {
        c.close();
        await owner?.close();
        owner = undefined;
        c = start();
        await until(() => !c.status().busy, label);
      },
      async close() { c.close(); await owner?.close(); await service.close(); },
    };
  }
  configure(first.env.LOCALAPPDATA, boardId, code);
  const host = t.mock.method(os, "hostname", () => "SAMPLE-DESK");
  const a = await pc(first, "作業室");
  host.mock.mockImplementation(() => "SAMPLE-NOTE");
  const b = await pc(second, "ノート", other);
  const reader = observePlaces(documents(viewer.db), boardId, Date.now, () => {});
  try {
    const login = await a.run({ action: "login" });
    assert.ok(login.authorized && login.registered && !login.enabled, login.message);
    assert.equal(login.choices?.name, "SAMPLE-DESK");
    assert.equal(login.choices?.projects.length, 1);
    assert.equal(submissions, 0);
    assert.equal((await root.collection("directory").doc("current").get()).get("slots").length, 0);
    const store = join(first.env.LOCALAPPDATA, "WorktreeBoard/firebase/windows");
    const file = readdirSync(store).find(f => f.endsWith(".dpapi") && f.startsWith("auth-"))!;
    assert.ok(file && !readFileSync(join(store, file)).includes(user.uid));
    await a.run({ action: "save", choices: a.choices });
    assert.equal(b.state().ready, false);
    const folder = first.data;
    const key = (await a.command({ action: "export", folder })).transferKey!;
    assert.ok(key && !a.state().transferKey);
    await assert.rejects(a.command({ action: "export", folder }));
    assert.ok(!readFileSync(join(folder, "WorktreeBoard.wtb")).includes(boardId));
    await assert.rejects(b.command({ action: "import", folder, code: "0".repeat(32) }));
    assert.ok((await b.command({ action: "import", folder, code: key })).ready);
    if (separate) {
      const denied = await b.run({ action: "login" });
      assert.ok(!denied.authorized && !denied.draft);
      const invited = await a.run({ action: "invite", email: email.toUpperCase() });
      assert.equal(invited.links?.[0]?.email, email, invited.message);
    }
    const request = await b.run({ action: "login" });
    assert.equal(request.draft?.approved, false, request.message);
    assert.equal(request.draft?.name, "SAMPLE-NOTE");
    if (separate) {
      assert.equal(request.remoteEmail, email);
      assert.equal(request.draft?.email, email);
      assert.equal(request.links, undefined);
      await assert.rejects(directory(), { code: "permission-denied" });
    }
    assert.ok(!(await b.run({ action: "finish" })).registered);
    const ticket = request.draft!.ticket;
    const pending = (await a.run({ action: "refresh" })).pending[0];
    assert.equal(pending?.ticket, ticket);
    assert.equal(pending?.name, "SAMPLE-NOTE");
    assert.equal(pending?.email, separate ? email : undefined);
    await a.run({ action: "approve", ticket });
    await until(() => b.state().registered && !b.state().busy, () => b.state().message);
    assert.equal(b.state().enabled, false);
    if (separate) {
      await assert.rejects(b.command({ action: "export", folder: second.data }));
      assert.equal(b.state().links, undefined);
      assert.ok((await directory()).exists());
    }
    assert.equal(submissions, 0);
    assert.equal((await root.collection("directory").doc("current").get()).get("slots").length, 0);
    await a.run({ action: "resume" });
    await a.sent();
    await b.run({ action: "save", choices: { ...b.choices, history: true } });
    await b.run({ action: "resume" });
    await b.sent();
    const visible = () => reader.current().slots.filter(s => s.online && s.view?.rows.length);
    await until(() => visible().length === 2, () => "2台とも全 PC に表示");
    assert.equal(visible()[0]!.group, visible()[1]!.group);
    assert.notEqual(visible()[0]!.pc, visible()[1]!.pc);
    assert.equal((await directory()).get("slots").length, 2);
    const desktop = () => visible().find(s => s.name === "作業室")?.view?.version;
    const before = desktop();
    await a.edit();
    const notebook = visible().find(s => s.name === "ノート")!;
    const query = { slot: notebook.slot, version: notebook.view!.version, kind: "projectGraph" as const, placeId: null, cursor: null };
    const result = await api({ op: "graph", query }, await guest.getIdToken());
    assert.ok(result && typeof result === "object" && "status" in result && result.status === "pending");
    await until(() => answered && !!desktop() && desktop() !== before, () => "変更の再送と別 PC の履歴応答");
    assert.ok((await reader.readGraph(query)).page.commits.length > 0);
    assert.doesNotMatch(JSON.stringify(b.state()), /secret|matchKey|bootstrap|clientId|transferKey/);
    assert.ok(!(await b.run({ action: "pause" })).enabled);
    host.mock.mockImplementation(() => "RENAMED-PC");
    await b.restart();
    assert.ok(b.state().registered && !b.state().enabled);
    assert.equal(b.state().deviceName, "RENAMED-PC");
    assert.equal(b.state().choices?.name, "ノート");
    assert.deepEqual(b.device(), { pc: notebook.pc, generation: notebook.generation, name: "ノート",
      projects: [{ slot: notebook.slot, project: b.choices.projects[0]!.project }] });
    await b.run({ action: "resume" });
    await b.sent();
    const previous = submissions;
    await a.restart();
    assert.ok(a.state().authorized && !a.state().enabled, a.state().message);
    assert.equal(submissions, previous);
    assert.equal(a.prompts(), 1);
    assert.equal(b.prompts(), 1);
    await a.run({ action: "save", choices: { ...a.choices, projects: [] } });
    await a.run({ action: "resume" });
    assert.ok(a.state().registered && a.state().enabled);
    assert.equal(a.state().choices?.projects.length, 0);
    assert.equal(submissions, previous);
    await a.restart();
    assert.equal(a.state().choices?.projects.length, 0);
    await a.run({ action: "save", choices: a.choices });
    await a.run({ action: "resume" });
    await a.sent();
    await a.add();
    assert.equal(a.state().choices?.projects.length, 2);
    assert.equal(a.prompts(), 1);
    if (separate) {
      const remotePc = (await a.run({ action: "refresh" })).links?.[0];
      assert.ok(remotePc && "pc" in remotePc && remotePc.name === "ノート");
      const unlink = await a.run({ action: "unlink", id: remotePc.id, pc: remotePc.pc });
      assert.deepEqual(unlink.links, [], unlink.message);
      await assert.rejects(directory(), { code: "permission-denied" });
      await assert.rejects(api({ op: "graph", query }, await guest.getIdToken()), { status: 403 });
      await until(() => visible().length === 2 && visible().every(s => s.pc !== remotePc.pc), () => "所有者の2件のみ残る");
      await b.restart();
      assert.ok(!b.state().registered && !b.state().authorized && !b.state().enabled);
      assert.ok(a.state().registered && a.state().authorized && a.state().enabled);
    }
    await a.run({ action: "logout" });
    await a.restart();
    assert.ok(!a.state().authorized && a.state().registered && !a.state().enabled);
    await assert.rejects(a.command({ action: "export", folder: second.data }));
    assert.equal(a.prompts(), 1);
  } finally {
    if (old === undefined) delete process.env.BOARD_OWNER_UID;
    else process.env.BOARD_OWNER_UID = old;
    reader.close();
    await Promise.all([a.close(), b.close(), viewer.close(), remote.close()]);
  }
});
