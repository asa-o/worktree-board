import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { github, origin } from "../src/cloud/origin.ts";
import { gitLab } from "./git-lab.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { join } from "node:path";
import { openState, stop } from "../src/cloud/state.ts";
import { reconcile } from "../src/cloud/queue.ts";
import { projects } from "../src/cloud/automatic.ts";
import { dpapi, identity } from "../src/cloud/credentials.ts";
import { standard } from "../src/cloud-contract/automatic.ts";

test("GitHub の所有者と名前だけを厳密に比較し、別ホストや曖昧な構文を拒否", () => {
  for (const url of ["git@github.com:Team/Trip.git", "https://GitHub.com:443/team/trip/",
    "ssh://git@github.com:22/team/TRIP.git", "https://github.com/team/trip"]) {
    assert.equal(github(url)?.canonical, "github:v1:team/trip");
  }
  for (const url of ["http://github.com/a/b", "https://a@github.com/a/b", "https://github.com/a/b?ref",
    "https://github.com.evil.invalid/a/b", "https://github.com/a/..", "https://github.com/a/b%2f",
    "https://github.com/a/b\n", "ssh://git@github.com:443/a/b", "git@github.com:/a/b",
    "git@github.com:a/b#c", "https://github.com/a/a.git.git", "https://github.com/a/b\nhttps://github.com/a/b"]) {
    assert.equal(github(url), undefined);
  }
});

test("一時 Git の URL 置換、取得と送信の相違、複数 URL、鍵の分離と除外を確認", async t => {
  let store: ReturnType<typeof openState> | undefined;
  t.after(() => store?.close());
  const lab = gitLab(t), config = settings(join(lab.data, "config.json"));
  config.save(lab.configs({ localOnly: true }));
  const service = boardService(lab.db, config, lab.run);
  await service.rescan({});
  const project = service.confirmed().projects[0]!;
  assert.equal(project.localOnly, true);
  assert.equal(settings(join(lab.data, "config.json")).repositories[0]?.localOnly, true);
  const key = randomBytes(32);
  const inspect = () => origin(lab.run, project, key, 1);
  assert.equal((await inspect()).match, null);
  const git = (...args: string[]) => lab.git(lab.main, ...args);
  git("remote", "add", "origin", "https://github.com/sample-team/trip.git");
  const https = await inspect();
  assert.match(https.match!, /^[a-f0-9]{64}$/);
  assert.doesNotMatch(JSON.stringify(https), /github|sample-team|https/);
  assert.notEqual((await origin(lab.run, project, randomBytes(32), 1)).match, https.match);
  git("config", "url.git@github.com:.insteadOf", "short:");
  git("remote", "set-url", "origin", "short:Sample-Team/Trip.git");
  assert.equal((await inspect()).match, https.match);
  git("remote", "set-url", "--push", "origin", "git@github.com:fork/trip.git");
  assert.equal((await inspect()).match, null);
  git("config", "--unset", "remote.origin.pushurl");
  git("remote", "set-url", "--add", "origin", "short:Sample-Team/Trip.git");
  assert.equal((await inspect()).match, null);
  const db = store = openState(lab.data, randomUUID(), true);
  const slot = randomUUID();
  db.prepare("INSERT INTO binding(slot,project,allow,status) VALUES(?,?,'[]','active')").run(slot, project.id);
  db.prepare("INSERT INTO packet(seq,slot) VALUES(1,?)").run(slot);
  reconcile(db, lab.db, service.confirmed());
  assert.equal(db.prepare("SELECT 1 FROM packet").get(), undefined);
  assert.equal(db.prepare("SELECT status FROM binding").get()?.status, "blocked");
  stop(db, slot);
  assert.ok(db.prepare("SELECT 1 FROM excluded WHERE project=?").get(project.id));
});

test("16枠使用中は新規登録を保留し、既存の同期を止めず空きが出たときだけ再開", { skip: process.platform !== "win32" }, async t => {
  let store: ReturnType<typeof openState> | undefined;
  t.after(() => store?.close());
  const lab = gitLab(t), config = settings();
  config.save(lab.configs({}));
  const service = boardService(lab.db, config, lab.run);
  await service.rescan({});
  const project = service.confirmed().projects[0]!;
  const deviceId = randomUUID(), db = store = openState(lab.data, deviceId, true);
  db.prepare("UPDATE automatic SET enabled=1,protected=?").run(dpapi(randomBytes(32), true));
  for (let n = 0; n < 16; n++) {
    db.prepare("INSERT INTO binding(slot,project,allow,status) VALUES(?,?,'[]','active')").run(randomUUID(), "架空" + n);
  }
  const requests: string[] = [];
  t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
    if (url.endsWith("/scope")) return Response.json({ extra: [], slots: [] });
    const slotId = JSON.parse(String(init.body)).slotId;
    requests.push(slotId);
    return Response.json({ slot: standard(slotId) });
  });
  const registration = projects(db, service.confirmed, lab.main, {
    deviceId, fileId: identity(lab.main), secret: randomBytes(32).toString("base64url"),
    target: { projectId: "fictional-board", region: "asia-northeast1" },
  }, lab.run);
  t.after(() => registration.close());
  await registration.scan();
  const pending = db.prepare("SELECT slot,warning FROM autolink WHERE project=?").get(project.id)!;
  assert.match(String(pending.warning), /上限/);
  await registration.scan();
  assert.equal(registration.ready(), true);
  assert.deepEqual(requests, []);
  assert.equal(db.prepare("SELECT count(*) AS n FROM binding WHERE status='active'").get()?.n, 16);
  db.prepare("DELETE FROM binding WHERE project='架空0'").run();
  await registration.scan();
  assert.deepEqual(requests, [pending.slot]);
  assert.equal(db.prepare("SELECT status FROM binding WHERE slot=?").get(pending.slot!)?.status, "active");
});
