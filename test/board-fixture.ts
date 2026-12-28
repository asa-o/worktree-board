import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { applyEvents } from "../src/activity/store.ts";
import type { ActivityEvent, Source, WorktreeId } from "../src/contracts.ts";
import { createLab } from "../src/probe/lab.ts";
import { openBoard, saveScan } from "../src/git/database.ts";
import { parseConfig, type Discovery, type Inspection, type Integration } from "../src/git/model.ts";
import { boardService } from "../src/board/service.ts";
import { settings } from "../src/board/settings.ts";

const names = ["旅の手帳", "音声メモ", "週末カレンダー", "本棚"];
const subjects = [
  "地図のピンに訪問日のラベルを表示する", "録音中のタイマーのずれを修正する", "日付選択のキーボード操作に対応する",
  "読了した本の並び順を保存する", "旅程表を印刷するときの余白を調整する", "音声の再生速度を設定に追加する",
  "祝日の表示色を変更する", "表紙画像の読み込みを軽くする", "経由地の並べ替えに対応する", "録音の保存場所を表示する",
  "繰り返し予定の終了日を指定できるようにする", "著者名で本棚を絞り込む",
];
export const keyword = "文字起こしの検索候補";
const hash = (index: number) => (1234567 + index * 456789).toString(16).repeat(8).slice(0, 40);
const base = hash(412);
const instant = "2026-12-29T05:38:00.000Z";

// 入力は架空の観測のみ。Git や実際の設定を参照しない。
function entry(i: number, path: string): Inspection {
  const main = i < 0;
  const special = i === 97;
  const target = (i + 4) % 4 === 3 ? "develop" : "main";
  const detached = i === 18;
  const titles = ["visit-label", "recorder-timer", "keyboard", "reading-order", "print-layout", "playback-speed",
    "holidays", "cover-cache", "waypoints", "recording-path", "repeat-until", "author-search"];
  const same = i % 5 === 1 || main;
  const inside = i % 5 === 0 && !main;
  const head = same ? base : hash(i);
  const integration: Integration = same ? { state: "same", reason: "same", ahead: 0, behind: 0 } :
    inside ? { state: "included", reason: "ancestor", firstIncluded: hash(201 + i), ahead: 0, behind: 3 } :
    { state: "outside", reason: "different", ahead: 2, behind: 1 };
  const folder = main ? path : path + "-feature-" + i;
  const modified = [0, 3, 5, 11, 12, 17, 23, 30, 32, 43, 76].includes(i) || special;
  return {
    main, path: folder, identity: folder, adminDir: folder + "/.git", bare: false, prunable: false, locked: i === 4,
    branch: detached ? null : main ? target : "feature/" + titles[i % titles.length] + "-" + i,
    head, subject: special ? keyword + "を日本語で絞り込めるようにする" + "長い機能名の表示確認".repeat(15) :
      i === 100 ? "検索画面の配色を見直す" : subjects[i % subjects.length] ?? "初回の登録",
    detached, reachable: detached ? false : null, target, targetHead: base, originHead: null, integration, issues: [],
    changes: { tracked: modified ? 2 : 0, staged: 0, unstaged: i === 3 ? 1 : modified ? 2 : 0, conflicts: i === 3 ? 1 : 0,
      renamed: 0, untracked: modified && i % 2 === 1 ? 1 : 0 },
  };
}

export function samples(t: TestContext, activity = false) {
  const db = openBoard(":memory:");
  t.after(() => db.close());
  const config = settings();
  const repositories = parseConfig({ repositories: names.map((name, index) => ({
    name, path: resolve("D:/架空", name), target: index === 3 ? "develop" : "main",
  })) }, ".");
  config.save(repositories);
  const data: Discovery[] = repositories.map((repo, index) => ({
    config: repo, commonDir: repo.path + "/.git", candidates: ["main", "develop"], issues: [], attempts: 1,
    entries: [entry(index - 4, repo.path), ...Array.from({ length: 25 }, (_, n) => entry(n * 4 + index, repo.path))],
  }));
  data[0]!.entries.push(entry(100, repositories[0]!.path));
  saveScan(db, 0, "first", "test", "2026-12-28T02:20:00.000Z", data);
  data[0]!.entries.pop();
  saveScan(db, 1, "second", "test", "2026-12-29T04:20:00.000Z", data);
  saveScan(db, 2, "last", "test", instant, data);
  const noScan = async () => { throw new Error("試験データの再走査は禁止"); };
  if (!activity) return boardService(db, config, noScan);
  const lab = createLab();
  t.after(lab.close);
  const at = Date.parse(instant);
  const events: ActivityEvent[] = [];
  function add(index: number, source: Source, kind: ActivityEvent["kind"], seconds: number) {
    const row = db.prepare("SELECT id FROM worktrees WHERE path LIKE ?").get("%-feature-" + index)!;
    const key = (index * 7919 + (source === "claude" ? 86457 : 71145)).toString(16).padStart(8, "b");
    events.push({
      schemaVersion: 1, eventId: `evt_${events.length}`, worktreeId: row.id as WorktreeId,
      sessionKey: `session_${key}`, turnRef: `turn_${key}`, kind, source,
      observedAt: new Date(at - seconds * 1000).toISOString(),
    });
  }
  add(3, "claude", "turn.started", 240);
  add(3, "claude", "tool.used", 24);
  add(3, "codex", "permission.requested", 12);
  add(1, "codex", "permission.requested", 87);
  add(0, "claude", "turn.started", 152);
  add(4, "codex", "turn.stopped", 172);
  add(5, "claude", "turn.interrupted", 281);
  add(12, "codex", "tool.used", 360);
  add(97, "claude", "session.started", 940);
  applyEvents(db, events, instant);
  return boardService(db, config, noScan, { now: () => at, root: lab.data });
}
