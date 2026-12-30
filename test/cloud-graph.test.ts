import { test } from "node:test";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { gitLab } from "./git-lab.ts";
import { graphSample } from "./graph-fixture.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { openState, aliases, stop } from "../src/cloud/state.ts";
import { encodePage, readJob } from "../src/cloud/graphs.ts";
import type { Permission } from "../src/cloud-contract/view.ts";
import type { Job } from "../src/cloud-contract/graph.ts";

const common = () => ({ requestId: randomUUID(), lease: randomUUID(), offset: 0, until: new Date(Date.now() + 30000).toISOString() });

test("C24・C25 無効な要求は Git を読まない。登録した場所と版だけから親を読む", async t => {
  let state: ReturnType<typeof openState> | undefined;
  t.after(() => state?.close());
  const lab = gitLab(t);
  const config = settings();
  config.save(lab.configs({}));
  const a = lab.commit(lab.linked, "地図.txt", "経路");
  const b = lab.commit(lab.main, "手帳.txt", "行き先");
  lab.git(lab.linked, "merge", "--no-ff", "main", "-m", "合流");
  let reads = 0;
  const service = boardService(lab.db, config, async (...args) => { reads++; return lab.run(...args); });
  await service.rescan({});
  const row = service.confirmed().rows.find(r => !r.snapshot.main)!;
  const deviceId = randomUUID(), slotId = randomUUID(), db = openState(lab.data, deviceId, true);
  state = db;
  const grant: Permission = { slotId, fields: [], options: ["worktreeGraph", "subject"], rows: 2, omitted: 0 };
  db.prepare("INSERT INTO binding(slot,project,allow,status,paired,last) VALUES(?,?,'[]','active',1,1)").run(slotId, row.projectId);
  db.prepare("INSERT INTO view_grant VALUES(?,?)").run(slotId, JSON.stringify(grant));
  const versions = await service.historyVersions(row.projectId);
  const identify = aliases(db, slotId);
  const placeId = identify(row.id);
  const version = identify("version:" + placeId + ":" + versions.places.get(row.id));
  const input = { ...common(), kind: "worktreeGraph", slotId, placeId, version };
  reads = 0;
  for (const change of [{ path: "別の場所" }, { args: ["--all"] }, { placeId: randomUUID() }, { slotId: randomUUID() },
    { offset: -1 }, { offset: 100 }, { kind: "projectGraph" }, { version: randomUUID() }]) {
    assert.equal(await readJob(db, service, { ...input, ...change }, deviceId), undefined);
  }
  assert.equal(reads, 0);
  const refs = lab.git(lab.main, "show-ref");
  const data = await readJob(db, service, input, deviceId);
  const first = data!.page!.commits[0]!;
  assert.deepEqual(first.parents, [identify("commit:" + a), identify("commit:" + b)]);
  assert.doesNotMatch(JSON.stringify(data), /[0-9a-f]{40}|example.invalid|refs|\.txt|wt_/);
  assert.equal(lab.git(lab.main, "show-ref"), refs);
  assert.equal(lab.git(lab.linked, "status", "--porcelain"), "");
  lab.git(lab.main, "tag", "予定");
  assert.equal((await readJob(db, service, input, deviceId))?.error, "changed");
  stop(db, slotId);
  assert.equal(await readJob(db, service, input, deviceId), undefined);
});

test("C21・C25 渡せる件名・参照・作成者とバイト上限を検査し、ページ境界で欠落させない", () => {
  const page = graphSample(), slotId = randomUUID();
  const grant: Permission = { slotId, fields: [], options: ["projectGraph", "author", "subject", "refs"], rows: 3, omitted: 0 };
  const target: Job = { ...common(), kind: "projectGraph", slotId, version: randomUUID() };
  page.commits[0]!.author = "sample@example.invalid";
  page.commits[0]!.subject = "secret=fiction";
  page.commits[0]!.refs.push({ kind: "tag", name: "D:/架空" });
  const encode = (n: number) => encodePage(page, grant, target, () => randomUUID(), n);
  assert.equal(encode(10), undefined);
  const result = encode(800)!;
  assert.ok(result.commits.length > 0 && result.commits.length < 33 && result.more);
  assert.equal(result.omitted, 3);
  assert.doesNotMatch(JSON.stringify(result), /fiction|@|架空|[a-f0-9]{40}/);
});
