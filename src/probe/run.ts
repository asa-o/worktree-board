import { existsSync, readFileSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { source, type Source } from "../contracts.ts";
import { probe } from "./clients.ts";
import { endpoint, scenarios, type Scenario } from "./endpoint.ts";
import { createLab } from "./lab.ts";
import { fields, hookNames, ProbeError } from "./layout.ts";

function observations(product: Source, data: string) {
  const schema = z.strictObject({
    name: z.enum(hookNames(product)),
    keys: z.record(z.enum(fields), z.boolean()),
    elapsedMs: z.number().nonnegative(),
  });
  return ["linked", "main"].flatMap(tree => {
    const file = join(data, tree + ".jsonl");
    if (!existsSync(file)) return [];
    return readFileSync(file, "utf8").trim().split("\n").map(line => {
      const { name, keys, elapsedMs } = schema.parse(JSON.parse(line));
      return { tree, name, keys: fields.filter(k => keys[k]), elapsedMs };
    });
  });
}

const activity = process.argv[2] === "--activity";

async function run(product: Source, scenario: Scenario) {
  const lab = createLab();
  let close: (() => Promise<void>) | undefined;
  try {
    let root: string | undefined;
    let collect: (() => string[]) | undefined;
    if (activity) {
      const { openBoard } = await import("../git/database.ts");
      const { boardService } = await import("../board/service.ts");
      const { settings } = await import("../board/settings.ts");
      const { reader } = await import("../git/read.ts");
      root = lab.board ? lab.board + ".hooks" : join(lab.root, "受信 試験.sqlite.hooks");
      const db = openBoard(lab.board ?? ":memory:");
      const service = boardService(db, settings(), reader(10000, lab.env), { root });
      close = async () => {
        // 長いシナリオで tick が開始した登録確認も、DB や一時 Git を閉じる前に待つ。
        try { await service.close(); }
        finally { db.close(); }
      };
      await service.configure(null, { path: lab.main, target: "main" });
      if (scenario === "stopped") rmdirSync(join(root, "inbox"));
      collect = () => {
        service.tick();
        return db.prepare("SELECT kind FROM events ORDER BY seq").all().map(row => String(row.kind));
      };
    }
    if (scenario === "stopped") rmdirSync(lab.data);
    const api = await endpoint(product, lab, scenario);
    try {
      const client = await probe(product, lab, api, scenario, root);
      const received = collect?.();
      const events = observations(product, lab.data);
      const count = (name: string, tree?: string) =>
        events.filter(e => e.name === name && (!tree || e.tree === tree)).length;
      const peer = existsSync(join(lab.root, "peer"));
      const receipt = join(lab.data, "report");
      const mcp = existsSync(receipt);
      const file = join(lab.cwd, "probe.txt");
      const edit = existsSync(file) && readFileSync(file, "utf8").trim() === "ok";
      const { context, result, listed, failedTool, denied, moved } = api.seen;
      const active = scenario !== "untrusted" && scenario !== "stopped";
      const report = scenario === "normal" || scenario === "interrupt" || scenario === "move";
      const start = scenario === "denied" ? "main" : "linked";
      const checks: Record<string, boolean> = {
        "応答終了": client.code === 0 && client.replied,
        "既存フック": peer,
        "フック受信": active
          ? count("SessionStart", start) === 1 && count("UserPromptSubmit", start) >= 1 && count("Stop") === 1 &&
            events.every(e => e.keys.includes("session_id") && e.keys.includes("cwd"))
          : events.length === 0,
        "追加指示": context === active,
        "ツール登録": listed === (scenario !== "unsupported"),
        "試験報告": mcp === report && result === report && (!mcp || readFileSync(receipt, "utf8") === "1"),
      };
      if (received) {
        const stop = scenario === "action" ? "turn.action" :
          product === "claude" && scenario === "question" ? "turn.question" : "turn.stopped";
        checks["稼働受信"] = active ? ["session.started", "turn.started", stop].every(k => received.includes(k))
          : !received.length;
        if (scenario === "normal") checks["稼働ツール"] = received.includes("tool.used");
        if (scenario === "denied" && product === "codex") checks["承認要求"] = received.includes("permission.requested");
        if (scenario === "interrupt" && product === "codex") checks["稼働中断"] = received.includes("turn.interrupted");
        if (product === "codex" && (scenario === "question" || scenario === "async-question")) {
          const expected = scenario === "question" ? "question.waiting" : "question.asked";
          checks["質問の表示と解除"] = received.filter(k => k.startsWith("question.")).join() === expected + ",question.resolved";
        }
      }
      if (scenario === "normal") {
        checks["編集"] = edit;
        checks["ツール失敗"] = failedTool;
        checks["ツール通知"] = product === "claude"
          ? count("PostToolUse") === 2 && count("PostToolUseFailure") === 1
          : count("PostToolUse") === 3;
      }
      if (scenario === "denied") checks["権限拒否"] = denied;
      if (scenario === "move") checks["シェル内の移動"] = moved;
      if (scenario === "interrupt") {
        checks["中断後の再開"] = count("UserPromptSubmit") === 2 && count("PostToolUse") === 1;
        if (product === "codex") {
          checks["中断通知"] = count("Interrupt", "linked") === 1;
          checks["作業場所の変更"] = count("UserPromptSubmit", "main") === 1 && count("Stop", "main") === 1;
        }
      }
      const missing = Object.keys(checks).filter(key => !checks[key]);
      const status = missing.length ? "要確認" : {
        normal: "報告の往復を確認", denied: "報告を拒否、応答は継続", untrusted: "信頼待ち",
        unsupported: "MCP 未登録", stopped: "受信先停止、応答は継続",
        interrupt: "中断後に再開", move: "別ツリーでコマンド実行",
        question: product === "claude" ? "質問で終了した通知を確認" : "質問で停止し回答後に再開",
        "async-question": "質問後も処理を継続し途中入力で解除",
        action: "手動操作の依頼を終了時に検出",
      }[scenario];
      console.log(JSON.stringify({ product, scenario, ...client, status, missing, ...api.seen, peer, mcp, edit, received, events }));
      if (missing.length) process.exitCode = 1;
    } finally {
      api.close();
    }
  } finally {
    try { await close?.(); }
    finally { lab.close(); }
  }
}

const args = process.argv.slice(activity ? 3 : 2);
const product = source.safeParse(args[0]);
const selected = args[1] ?? "normal";
const cases = scenarios.filter(name =>
  (selected === name || selected === "all") &&
  (name !== "question" || activity) &&
  (!(name === "async-question" || name === "action") || (activity && product.data === "codex")) &&
  !(name === "untrusted" && product.data === "claude") &&
  !(name === "move" && product.data === "codex"));
if (!product.success || !cases.length || args.length > 2) {
  console.error("使い方  npm run probe -- <claude|codex> [normal|denied|untrusted|unsupported|stopped|interrupt|move|all] または npm run probe:activity -- <claude|codex> question / codex <async-question|action>");
  process.exitCode = 1;
} else {
  for (const scenario of cases) {
    try {
      await run(product.data, scenario);
    } catch (error) {
      const reason = error instanceof ProbeError ? error.message : "実行または試験領域の片付けに失敗しました";
      console.error(JSON.stringify({ product: product.data, scenario, status: "要確認", reason }));
      process.exitCode = 1;
    }
  }
}
