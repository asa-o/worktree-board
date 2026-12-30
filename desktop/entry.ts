import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { runBoard } from "../src/board/runtime.ts";
import { pinGit } from "../src/git/read.ts";
import { boardTarget } from "../src/cloud-contract/environment.ts";

// W0 専用。配布先の設定や通常版の保存先は参照しない。
const root = join(process.env.LOCALAPPDATA!, "Worktree Board 試験");
const file = join(root, "試験.sqlite");
const command = process.argv[2];
assert.equal(process.argv.length, 3);
await pinGit();

if (command === "hook") {
  process.argv.splice(2, 1, "codex", file + ".hooks");
  await import("../src/activity/hook.ts");
} else if (command === "mcp") {
  process.argv.splice(2, 1, "codex", "mcp", "--db", file);
  await import("../src/progress/cli.ts");
} else {
  assert.equal(command, "serve");
  const target = boardTarget.parse(JSON.parse(readFileSync(join(import.meta.dirname, "target.json"), "utf8")));
  assert.equal(target.boardDomain, "board.example.com");
  const stopped = new Promise<void>(resolve => process.stdin.once("end", resolve));
  process.stdin.resume();
  await runBoard({ file, port: 0, dist: join(import.meta.dirname, "dist") }, async ({ service, server }) => {
    await service.rescan({});
    const response = await fetch(server.origin + "/api/overview", {
      headers: { authorization: "Bearer " + server.token },
    });
    assert.ok(response.ok);
    assert.equal((await response.json()).rows.length, 1);
    const html = await (await fetch(server.origin)).text();
    const urls = [...html.matchAll(/(?:src|href)="(\/assets\/[\w.-]+\.(?:js|css))"/g)];
    assert.ok(urls.length >= 2);
    for (const [, url] of urls) {
      const asset = await fetch(server.origin + url);
      assert.ok(asset.ok && (await asset.arrayBuffer()).byteLength);
    }
    process.stdout.write("ready\n");
    await stopped;
  });
}
