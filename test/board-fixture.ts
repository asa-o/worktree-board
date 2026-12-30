import { resolve } from "node:path";
import type { TestContext } from "node:test";
import { applyEvents } from "../src/activity/store.ts";
import type { ActivityEvent, Source, Stage, WorktreeId } from "../src/contracts.ts";
import { applyReport, associate } from "../src/progress/store.ts";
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
const mainSubjects = ["旅程表に移動時間を表示する", "録音形式の設定を保存する", "月表示の行間を調整する", "本の登録画面を統合する"];
const instant = "2026-12-29T05:38:00.000Z";

// 入力は架空の観測のみ。Git や実際の設定を参照しない。
function entry(i: number, path: string): Inspection {
  const main = i < 0;
  const special = i === 97;
  const project = (i + 4) % 4;
  const target = project === 3 ? "develop" : "main";
  const base = hash(412 + project);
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
  const modified = [-4, 0, 3, 5, 11, 12, 17, 23, 30, 32, 43, 76].includes(i) || special;
  return {
    main, path: folder, identity: folder, adminDir: folder + "/.git", bare: false, prunable: false, locked: i === 4,
    branch: detached ? null : main ? target : "feature/" + titles[i % titles.length] + "-" + i,
    head, subject: main ? mainSubjects[project]! :
      special ? keyword + "を日本語で絞り込めるようにする" + "長い機能名の表示確認".repeat(15) :
      i === 100 ? "検索画面の配色を見直す" : subjects[i % subjects.length]!,
    ...(main && { committedAt: "2026-12-28T01:42:00.000Z" }),
    detached, reachable: detached ? false : null, target, targetHead: base,
    originHead: project === 0 ? base : project === 3 ? hash(380) : null, integration, issues: [],
    changes: { tracked: modified ? 2 : 0, staged: 0, unstaged: i === 3 ? 1 : modified ? 2 : 0, conflicts: i === 3 ? 1 : 0,
      renamed: 0, untracked: modified && i % 2 === 1 ? 1 : 0 },
  };
}

export function missingFolder(t: TestContext) {
  const db = openBoard(":memory:");
  t.after(() => db.close());
  const config = settings();
  const repo = parseConfig({ repositories: [{ name: names[0], path: resolve("D:/架空/旅の手帳"), target: "main" }] }, ".")[0]!;
  config.save([repo]);
  const folder = entry(8, repo.path);
  const data: Discovery = {
    config: repo, commonDir: repo.path + "/.git", candidates: ["main"], issues: [], attempts: 1,
    entries: [entry(-4, repo.path), folder, entry(0, repo.path), entry(12, repo.path), entry(16, repo.path)],
  };
  saveScan(db, 0, "before", "test", "2026-12-29T05:24:00.000Z", [data]);
  delete folder.subject;
  Object.assign(folder, { prunable: true, adminDir: null, identity: null, target: null, targetHead: null, originHead: null,
    changes: null, issues: ["prunable"], integration: { state: "pending", reason: "prunable" } });
  saveScan(db, 1, "after", "test", instant, [data]);
  return boardService(db, config, async () => { throw new Error("保管で Git を呼び出さない"); },
    { now: () => Date.parse(instant) + 60_000 });
}

export function samples(t: TestContext, activity: boolean | "questions" | "occupied" = false, source?: ReturnType<typeof openBoard>,
  completed: boolean | "archived" = false) {
  const db = source ?? openBoard(":memory:");
  if (!source) t.after(() => db.close());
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
    const path = index < 0 ? repositories[index + 4]!.path : "%-feature-" + index;
    const row = db.prepare("SELECT id FROM worktrees WHERE path LIKE ?").get(path)!;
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
  add(-4, "codex", "permission.requested", 42);
  if (activity === "questions") {
    add(1, "codex", "turn.started", 120);
    add(1, "codex", "question.asked", 18);
    add(1, "codex", "tool.used", 8);
    add(12, "codex", "question.waiting", 26);
    add(9, "codex", "turn.started", 105);
    add(9, "codex", "turn.action", 14);
    add(9, "codex", "session.ended", 13);
  } else add(1, "codex", "permission.requested", 87);
  add(0, "claude", "turn.started", 152);
  add(4, "codex", "turn.stopped", 172);
  add(5, "claude", "turn.interrupted", 281);
  if (activity === "occupied") add(5, "codex", "turn.started", 200);
  add(6, "claude", "turn.started", 160);
  add(6, "claude", "turn.question", 65);
  add(12, "codex", "tool.used", 360);
  add(97, "claude", "session.started", 940);
  const candidates = [10, 15, 16, 20, 21, 25, 26, 31];
  if (completed) for (const i of candidates) add(i, i % 2 ? "claude" : "codex", "session.ended", i * 120);
  applyEvents(db, events, instant);
  function report(index: number, source: Source, title: string, stage: Stage, next: string, age: number, occupied = false) {
    const record = db.prepare(`SELECT w.id, json_extract(o.payload,'$.head') head FROM worktrees w
      JOIN observations o ON o.worktree_id=w.id WHERE o.scan_id='last' AND w.path LIKE ?`).get("%-feature-" + index)!;
    const event = events.find(e => e.worktreeId === record.id && e.source === source && e.kind === "turn.started");
    const value = applyReport(db, source, {
      requestId: "req_sample_" + index + (occupied ? "_" + stage : ""), create: true, expectedRevision: 0, worktreeId: record.id, head: record.head,
      turnRef: event?.turnRef, title, stage, next,
      verification: index === 3 ? { status: "partial", checked: "並べ替えの単体試験 12件が成功", remaining: "端末を再起動した後の表示順" } :
        stage === "awaiting_merge" ? { status: "passed", checked: "画面試験" } : { status: "not_run" },
    }, new Date(at - age * 1000).toISOString(), String(record.head));
    if (occupied ? value.reason !== "occupied" : value.status !== "accepted") throw new Error("試験用の報告を保存できません");
    if (completed === "archived" && index === 10) {
      associate(db, value.taskId!, { action: "archive", worktreeId: record.id as WorktreeId, expectedRevision: 1 },
        instant, String(record.head), { digest: null });
    }
  }
  report(3, "claude", "本棚の並び順を記憶", "implementing", "並び替えの競合を解消し、保存した順序で開くか確認する", 60);
  report(1, "codex", "録音タイマーのずれを修正", "testing", "一時停止からの復帰を確認する", 95);
  if (activity === "questions") report(9, "codex", "録音の保存先を連携", "testing", "サインイン後に保存先の接続を確認する", 25);
  report(0, "claude", "訪問日の地図ラベル", "awaiting_merge", "本流への反映を確認", 90);
  report(5, "claude", "再生速度の設定", "awaiting_review", "速度の選択肢をレビュー", 310);
  if (activity === "occupied") {
    report(5, "codex", "再生速度の記憶", "researching", "保存先を確認する", 180, true);
    report(5, "codex", "再生速度の記憶", "implementing", "前回の再生速度を読み込む", 90, true);
    report(5, "codex", "再生速度の記憶", "testing", "アプリを開き直して再生速度を確認する", 15, true);
  }
  report(6, "claude", "カレンダーの祝日表示", "designing", "祝日の配色を決める", 72);
  report(12, "codex", "旅程表の訪問日表示", "awaiting_merge", "地図の変更を取り込む", 420);
  report(14, "claude", "カレンダーのキーボード移動", "awaiting_merge", "次のリリースへ統合", 530);
  report(17, "codex", "再生速度のプリセット", "on_hold", "初期値の決定待ち", 670);
  report(97, "claude", keyword + "の絞り込み" + "長い機能名の表示確認".repeat(6), "designing", "表記ゆれを調べる", 1120);
  if (completed) for (const i of candidates) {
    report(i, i % 2 ? "claude" : "codex", subjects[i % subjects.length]!, "done", "取り込み後の確認まで完了", i * 120 + 20);
  }
  return boardService(db, config, noScan, { now: () => at, root: lab.data });
}
