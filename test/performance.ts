import assert from "node:assert/strict";
import { execFile, execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { arch, cpus, release, totalmem } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { parseArgs } from "node:util";
import { chromium, type Browser, type Page } from "playwright-core";
import { serve } from "../src/board/server.ts";
import { boardService, type BoardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";
import { openBoard } from "../src/git/database.ts";
import { reader } from "../src/git/read.ts";
import { createLab, type Lab } from "../src/probe/lab.ts";

// 実プロジェクトや利用者の設定は受け付けない。出力は試験条件と集計だけ。
export function prepare(lab: Lab) {
  const git = (cwd: string, ...args: string[]) => execFileSync("git", [
    "-c", "user.name=Board", "-c", "user.email=board@example.invalid", ...args,
  ], { cwd, env: lab.env, windowsHide: true, stdio: ["ignore", "pipe", "pipe"], encoding: "utf8", timeout: 15000 }).trim();
  const repositories = [];
  for (let i = 0; i < 4; i++) {
    const path = join(lab.root, "試験 " + i);
    const target = i === 3 ? "develop" : "main";
    repositories.push({ path, target });
    mkdirSync(path);
    git(path, "init", "-q", "--template=", "--initial-branch=" + target);
    for (let n = 0; n < 64; n++) writeFileSync(join(path, n + ".txt"), "試験用\n");
    git(path, "add", ".");
    git(path, "commit", "-qm", "初期状態");
    writeFileSync(join(path, "0.txt"), "更新\n");
    git(path, "commit", "-qam", "比較先の変更");
    for (let j = 0; j < 25; j++) {
      const tree = join(lab.root, "追加 " + i + "-" + j);
      git(path, "worktree", "add", "-q", "-b", "feature/" + j, tree, j < 5 ? "HEAD~" : "HEAD");
      if (j >= 17) {
        writeFileSync(join(tree, "1.txt"), "変更 " + j + "\n");
        git(tree, "commit", "-qam", "機能 " + j);
      }
      if (j % 5 === 0) {
        writeFileSync(join(tree, "2.txt"), "編集中\n");
        writeFileSync(join(tree, "未追跡.txt"), "試験用\n");
      }
    }
  }
  const config = join(lab.data, "試験.json");
  writeFileSync(config, JSON.stringify({ repositories }));
  console.log(JSON.stringify({ cpu: cpus()[0]?.model, logical: cpus().length, GiB: Math.round(totalmem() / 2 ** 30),
    os: [process.platform, release(), arch()], node: process.version, git: git(lab.main, "--version"),
    repositories: 4, linked: 100, main: 4, tracked: 64 * 104, untracked: 20 }));
  return config;
}

async function replay(page: Page, lab: Lab, root: string, service: BoardService) {
  const hook = join(import.meta.dirname, "../src/activity/hook.ts");
  const places = service.list(false).rows.filter(r => r.snapshot.branch === "feature/20").slice(0, 2);
  const search = page.getByRole("searchbox");
  await search.focus();
  const times = { claude: [] as number[], codex: [] as number[] };
  for (let n = 0; n < 100; n++) {
    // 2製品のフックを並行起動。前の時刻を再計測しないよう、各行の DOM 反映まで待つ。
    await Promise.all((["claude", "codex"] as const).map(async (source, i) => {
      const row = places[i]!;
      const start = performance.now();
      const at = new Date().toISOString();
      const finished = new Promise<void>((done, reject) => {
        const child = execFile(process.execPath, [hook, source, root],
          { env: lab.env, windowsHide: true, timeout: 5000 }, (error, out, err) => {
            if (error || out || err) reject(new Error("通知コマンドの異常"));
            else done();
          });
        child.stdin!.end(JSON.stringify({ hook_event_name: "PostToolUse", cwd: row.snapshot.path,
          session_id: "試験", tool_use_id: String(n), tool_input: { text: "token=sample-only" } }));
      });
      const painted = page.waitForFunction(({ id, at }) => {
        const row = document.getElementById(id);
        return row?.querySelector(".state.running") && (row.querySelector("time")?.dateTime ?? "") >= at;
      }, { id: row.id, at }, { timeout: 10000 }).then(handle => {
        times[source].push(Math.round(performance.now() - start));
        return handle.dispose();
      });
      await Promise.all([finished, painted]);
    }));
  }
  assert.ok(await search.evaluate(el => el.matches(":focus")));
  assert.doesNotMatch(await page.locator("body").innerText(), /sample-only/);
  return Object.entries(times).map(([source, ms], i) => {
    const count = service.detail(places[i]!.id).activity.reduce((n, e) => n + e.count, 0);
    assert.equal(count, 100);
    ms.sort((a, b) => a - b);
    return { source, count, p95: ms[Math.ceil(ms.length * 0.95) - 1]!, max: ms.at(-1) };
  });
}

async function measure(browser: Browser, lab: Lab, config: string, file: string, cached: boolean, last: boolean, minutes: number) {
  const page = await browser.newPage({ viewport: { width: 1440, height: 980 }, locale: "ja-JP" });
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  const db = openBoard(file);
  const root = file + ".hooks";
  const service = boardService(db, settings(config), reader(10000, lab.env), { root });
  const server = await serve(service, 0);
  try {
    service.watch();
    const scan = service.rescan({}).then(elapsed);
    await page.goto(server.origin + "/#" + server.token);
    await page.waitForFunction(() => document.querySelectorAll(".row").length === 104, null, { timeout: 120000 });
    const list = elapsed();
    await page.locator(".inspector").getByText(/^(判定根拠|ブランチの先端)$/).waitFor({ timeout: 120000 });
    await page.locator(".inspector").getByText("追跡中", { exact: true }).waitFor();
    const detail = elapsed();
    const refresh = await scan;
    const board = service.list(false);
    assert.equal(await page.locator(".row .main-badge").count(), 4);
    assert.equal(await page.locator(".metrics button").filter({ hasText: "履歴内" }).locator("b").innerText(), "68");
    assert.ok(!board.partial && board.rows.length === 104 && board.rows.every(r => r.snapshot.changes));
    assert.equal(board.rows.filter(r => r.snapshot.integration.state === "outside").length, 32);
    assert.equal(board.rows.filter(r => r.snapshot.integration.state === "included").length, 20);
    assert.equal(board.rows.filter(r => r.snapshot.changes?.untracked === 1 && r.snapshot.changes.tracked === 1).length, 20);
    console.log(JSON.stringify({ cached, list, detail, refresh }));
    if (last) {
      const notifications = await replay(page, lab, root, service);
      console.log(JSON.stringify({ notifications }));
      if (notifications.some(r => r.p95 > 2000)) process.exitCode = 2;
      if (minutes) {
        const since = performance.now();
        const seq = service.diagnostics().sequence;
        await delay(minutes * 60000);
        await service.idle();
        const diagnostics = service.diagnostics();
        assert.ok(!diagnostics.failed && !diagnostics.partial && !diagnostics.reception.failure);
        assert.equal(await page.locator(".row").count(), 104);
        assert.equal(await page.locator(".notice.warning").count(), 0);
        assert.equal(db.prepare("PRAGMA integrity_check").get()!.integrity_check, "ok");
        const full = db.prepare("SELECT count(*) n FROM (SELECT scan_id FROM observations GROUP BY scan_id HAVING count(*)=104)").get()!.n;
        console.log(JSON.stringify({ seconds: Math.round((performance.now() - since) / 1000),
          changes: diagnostics.sequence - seq, full, staleRows: await page.locator(".row .state.stale").count() }));
      }
    }
    if (list > (cached ? 1000 : 10000) || detail > 30000 || refresh > 30000) process.exitCode = 2;
  } finally {
    await page.close();
    await server.close();
    db.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: { minutes: { type: "string" } } });
  const minutes = Number(values.minutes ?? 0);
  assert.ok(Number.isInteger(minutes) && minutes >= 0 && minutes <= 1440);
  const lab = createLab();
  try {
    const browser = await chromium.launch({ channel: process.env.BOARD_BROWSER ?? "chrome", headless: true });
    try {
      const config = prepare(lab);
      console.log(JSON.stringify({ browser: browser.version(), unit: "ms" }));
      for (let i = 1; i <= 5; i++) {
        const file = join(lab.data, "試験-" + i + ".sqlite");
        await measure(browser, lab, config, file, false, false, 0);
        await measure(browser, lab, config, file, true, i === 5, minutes);
      }
    } finally { await browser.close(); }
  } finally { lab.close(); }
}

if (import.meta.main) main().catch(error => {
  console.error("性能試験に失敗しました。", error.name, error.stack?.split("\n").find((s: string) => s.includes("performance.ts:"))?.match(/:\d+:\d+/)?.[0] ?? "");
  process.exitCode = 1;
});
