import { join } from "node:path";
import { boardService } from "../board/service.ts";
import { settings } from "../board/settings.ts";
import type { Source } from "../contracts.ts";
import { openBoard } from "../git/database.ts";
import { reader } from "../git/read.ts";
import { probe } from "./clients.ts";
import { endpoint, type Step } from "./endpoint.ts";
import { createLab } from "./lab.ts";
import { ProbeError } from "./layout.ts";

// 外部モデルを使わず、フックと MCP の戻り値だけで次のツール入力を組み立てる。
async function handoff(first: Source, second: Source) {
  const lab = createLab();
  const file = lab.board ?? join(lab.data, "進捗 試験.sqlite");
  const root = file + ".hooks";
  const db = openBoard(file);
  const service = boardService(db, settings(), reader(10000, lab.env), { root });
  try {
    await service.configure(null, { path: lab.main, target: "main" });
    service.watch();
    const place = service.list(false).rows.find(r => !r.snapshot.main)!.id;
    let task: string | undefined;
    for (const [i, product] of [first, second, second].entries()) {
      let ref: string | undefined;
      // 引き継ぎ側だけメインで起動し、既存ファイルを使って元のツリーを指定する。
      const fromMain = i > 0;
      const checks = { guide: false, tools: false, context: false, result: false };
      const step: Step = (round, input, last, tools) => {
        const call = (name: string, args: Record<string, unknown>) => product === "claude"
          ? { name: "mcp__board__" + name, input: args } : { namespace: "mcp__board", name, input: args };
        if (round === 1) {
          ref = /turnRef=(turn_[a-f0-9]{64})/.exec(input)?.[1];
          checks.guide = !!ref && input.includes("board_context") && input.includes("worktreePath") && input.includes("board_report");
          checks.tools = tools.includes("board_context") && tools.includes("board_report");
          if (checks.guide && checks.tools) return call("board_context", { turnRef: ref,
            ...(fromMain && { worktreePath: join(lab.linked, "sample.txt") }) });
        }
        const text = last.replaceAll("\\", "");
        if (round === 2) {
          const worktreeId = /"worktreeId":"(wt_[\w-]+)"/.exec(text)?.[1];
          const head = /"head":"([a-f0-9]+)"/.exec(text)?.[1];
          const revision = Number(/"revision":(\d+)/.exec(text)?.[1]);
          const id = /"taskId":"(task_[\w-]+)"/.exec(text)?.[1];
          checks.context = worktreeId === place && head === lab.head && revision === i && id === task &&
            (!i || (text.includes(i === 1 ? "awaiting_review" : "awaiting_merge") && text.includes("実機")));
          if (i === 2 || !checks.context) return;
          return call("board_report", { requestId: "req_trial_" + i, turnRef: ref, worktreeId, head,
            ...(id ? { taskId: id } : { create: true }), expectedRevision: revision,
            title: "検索候補の絞り込み", stage: i === 0 ? "awaiting_review" : "awaiting_merge",
            next: i === 0 ? "候補の順序をレビュー" : "本流への取り込みを確認",
            verification: { status: "partial", checked: i === 0 ? "単体試験" : "差分と候補の順序", remaining: "実機での操作" } });
        }
        if (round === 3) checks.result = text.includes('"status":"accepted"') && text.includes('"revision":' + (i + 1));
      };
      const api = await endpoint(product, lab, "normal", step);
      try {
        const client = await probe(product, fromMain ? { ...lab, cwd: lab.main } : lab, api, "normal", root, file);
        service.tick();
        await service.idle();
        const detail = service.detail(place);
        const value = detail.row.progress?.task;
        const missing = service.diagnostics().reception.sources[product].missingReports;
        const routed = !fromMain || (detail.activity.filter(e => e.source === product && e.kind === "turn.stopped" && !e.held).length === i &&
          service.list(false).rows.find(r => r.snapshot.main)?.sessions.length === 0 &&
          detail.row.sessions.some(s => s.source === product && s.missingReport === (i === 2)));
        const ok = client.replied && client.code === 0 && checks.guide && checks.tools && checks.context && routed &&
          checks.result === (i < 2) && value?.source === product && (!task || task === value.taskId) &&
          value.revision === Math.min(i + 1, 2) && detail.reports.length === value.revision &&
          value.stage === (i === 0 ? "awaiting_review" : "awaiting_merge") &&
          value.next === (i === 0 ? "候補の順序をレビュー" : "本流への取り込みを確認") &&
          value.verification?.remaining === "実機での操作" && !!value.session && missing === (i === 2 ? 1 : 0);
        console.log(JSON.stringify({ product, ...client, role: ["実装", "レビュー", "固定応答で報告を省略"][i],
          ...checks, fromMain, routed, missing, revision: value?.revision, ok }));
        if (!ok) throw new ProbeError("引き継ぎの確認に失敗しました");
        task = value?.taskId;
      } finally { api.close(); }
    }
  } finally {
    await service.close();
    db.close();
    lab.close();
  }
}

for (const pair of [["claude", "codex"], ["codex", "claude"]] as const) {
  try { await handoff(pair[0], pair[1]); }
  catch (error) {
    console.error(error instanceof ProbeError ? error.message : "試験の実行または片付けに失敗しました");
    process.exitCode = 1;
  }
}
