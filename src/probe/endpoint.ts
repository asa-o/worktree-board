import { createServer, type ServerResponse } from "node:http";
import { once } from "node:events";
import { randomUUID } from "node:crypto";
import { basename, join } from "node:path";
import { turnRef as reference, type Source, type BoardReport } from "../contracts.ts";
import { readJson } from "./input.ts";
import type { Lab } from "./lab.ts";
import { ProbeError, trees } from "./layout.ts";

type Tool = { name: string; namespace?: string; input: Record<string, unknown> };

function send(res: ServerResponse, type: string, payload: object) {
  res.write("event: " + type + "\ndata: " + JSON.stringify({ type, ...payload }) + "\n\n");
}

// 各 CLI が読む最小限の固定応答。外部モデルや認証は使わない。
function messages(res: ServerResponse, id: string, tool: Tool | undefined, question: boolean) {
  const usage = { input_tokens: 1, output_tokens: 1 };
  send(res, "message_start", { message: {
    id: "msg_" + id, type: "message", role: "assistant", model: "claude-sonnet-4-6",
    content: [], stop_reason: null, stop_sequence: null, usage,
  } });
  const block = tool ? { type: "tool_use", id: "toolu_" + id, name: tool.name, input: {} } : { type: "text", text: "" };
  const delta = tool ? { type: "input_json_delta", partial_json: JSON.stringify(tool.input) } :
    { type: "text_delta", text: question ? "試験終了。どちらの案にしますか？" : "試験終了" };
  send(res, "content_block_start", { index: 0, content_block: block });
  send(res, "content_block_delta", { index: 0, delta });
  send(res, "content_block_stop", { index: 0 });
  send(res, "message_delta", { delta: { stop_reason: tool ? "tool_use" : "end_turn", stop_sequence: null }, usage });
  send(res, "message_stop", {});
}

function responses(res: ServerResponse, id: string, tool?: Tool, text = "試験終了") {
  const response = { id: "resp_" + id, object: "response", status: "in_progress", output: [] };
  send(res, "response.created", { response });
  const item = tool
    ? { type: "function_call", id: "fc_" + id, call_id: "call_" + id, namespace: tool.namespace, name: tool.name, arguments: JSON.stringify(tool.input) }
    : { type: "message", id: "msg_" + id, role: "assistant", content: [{ type: "output_text", text }] };
  send(res, "response.output_item.added", { output_index: 0, item });
  send(res, "response.output_item.done", { output_index: 0, item });
  send(res, "response.completed", { response: { ...response, status: "completed", output: [item] } });
}

export const scenarios = ["normal", "denied", "untrusted", "unsupported", "stopped", "interrupt", "move", "question", "async-question", "action"] as const;
export type Scenario = typeof scenarios[number];

export type Step = (round: number, input: string, last: string, tools: string) =>
  Tool | undefined | Promise<Tool | undefined>;
export async function endpoint(product: Source, lab: Lab, scenario: Scenario, step?: Step) {
  const first = Promise.withResolvers<void>();
  let interruptedRef: string | undefined;
  const path = "/" + randomUUID();
  const seen = { requests: 0, context: false, listed: false, result: false, failedTool: false, denied: false, moved: false };
  const server = createServer(async (req, res) => {
    const route = path + (product === "claude" ? "/v1/messages" : "/responses");
    if (req.method !== "POST" || req.url?.split("?")[0] !== route) {
      res.writeHead(404).end();
      return;
    }
    const body = await readJson(req, 4 * 1024 * 1024);
    if (!body || typeof body !== "object" || ++seen.requests > 8) {
      res.writeHead(400).end();
      return;
    }
    const input = "messages" in body ? body.messages : "input" in body ? body.input : [];
    const last = JSON.stringify(Array.isArray(input) ? input.at(-1) ?? {} : {});
    const match = Array.from(JSON.stringify(input).matchAll(/turnRef=(turn_[\da-f-]{36})\b/g)).at(-1);
    const turnRef = reference.safeParse(match?.[1]).data;
    const tools = JSON.stringify("tools" in body ? body.tools : []);
    if (scenario === "interrupt" && seen.requests === 1) {
      // 途中で止められるよう、最初の応答を返さずに待つ。
      interruptedRef = turnRef;
      first.resolve();
      return;
    }
    seen.context ||= Boolean(turnRef && turnRef !== interruptedRef);
    seen.listed ||= tools.includes("board_report");
    seen.result ||= last.includes("試験報告を確認");

    let tool: Tool | undefined;
    const reportAt = scenario === "normal" ? 3 : scenario === "interrupt" || scenario === "move" ? 2 : 1;
    if (step) {
      tool = await step(seen.requests, JSON.stringify(input), last, tools);
    } else if (product === "codex" && seen.requests === 1 && (scenario === "question" || scenario === "async-question")) {
      tool = scenario === "async-question" ?
        { name: "request_user_input_async", input: { questions: [{ title: "配色は？", options: ["青", "赤"] }] } } :
        { name: "request_user_input", input: { questions: [{ id: "color", header: "配色", question: "配色は？",
          options: [{ label: "青", description: "寒色" }, { label: "赤", description: "暖色" }] }] } };
    } else if (scenario === "move" && seen.requests === 1) {
      tool = { name: "Bash", input: { command: "cd '../../" + trees.main + "' && pwd" } };
    } else if (scenario === "normal" && seen.requests === 1) {
      tool = product === "claude"
        ? { name: "Write", input: { file_path: join(lab.cwd, "probe.txt"), content: "ok" } }
        : { name: "exec_command", input: { cmd: "Set-Content -LiteralPath './probe.txt' -Value 'ok'", login: false } };
    } else if (scenario === "normal" && seen.requests === 2) {
      tool = product === "claude"
        ? { name: "Read", input: { file_path: join(lab.cwd, "absent.txt") } }
        : { name: "exec_command", input: { cmd: "exit 7", login: false } };
    } else if (scenario !== "question" && scenario !== "action" && seen.requests === reportAt && seen.listed && seen.context && turnRef) {
      if (scenario === "normal") {
        seen.failedTool = product === "claude" ? /does not exist|not found/i.test(last) : /(?:exited with code|exit code:) 7/i.test(last);
      }
      if (scenario === "move") {
        seen.moved = last.replaceAll("\\\\", "/").includes(basename(lab.root) + "/" + trees.main) && !last.includes('"is_error":true');
      }
      const atMain = scenario === "denied" || scenario === "move" || (scenario === "interrupt" && product === "codex");
      const report: BoardReport = {
        requestId: "req_test", worktreeId: atMain ? "wt_main" : "wt_linked",
        turnRef, create: true, expectedRevision: 0,
        title: "接続試験", stage: "testing", verification: { status: "not_run" }, head: lab.head,
      };
      tool = product === "claude" ? { name: "mcp__board__board_report", input: report }
        : { namespace: "mcp__board", name: "board_report", input: report };
    }
    if (scenario === "denied" && seen.requests === 2) {
      seen.denied = /denied|declined|rejected|requires approval|requires permission|permission to use|haven't granted|not allowed/i.test(last);
    }
    res.writeHead(200, { "Content-Type": "text/event-stream", "Cache-Control": "no-store" });
    if (product === "claude") messages(res, String(seen.requests), tool, scenario === "question");
    else responses(res, String(seen.requests), tool,
      scenario === "action" ? "試験終了。架空の認証画面でサインインしてください。完了後にお知らせください。" : undefined);
    res.end();
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address();
  if (!address || typeof address === "string") throw new ProbeError("試験用ポートを確保できません");
  return {
    base: "http://127.0.0.1:" + address.port + path, seen, firstRequest: first.promise,
    close() { server.close(); server.closeAllConnections(); },
  };
}
