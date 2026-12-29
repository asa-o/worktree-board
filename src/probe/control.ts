import type { ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";
import type { endpoint, Scenario } from "./endpoint.ts";
import type { Lab } from "./lab.ts";

export function channel(child: ChildProcessWithoutNullStreams) {
  const lines = createInterface({ input: child.stdout });
  const send = (data: unknown) => child.stdin.write(JSON.stringify(data) + "\n");
  child.stdin.on("error", () => {});
  child.stderr.resume();
  return { send, lines };
}

type Channel = ReturnType<typeof channel>;

export function initialize({ send }: Channel) {
  send({ id: 1, method: "initialize", params: {
    clientInfo: { name: "probe", version: "0.1.0" }, capabilities: { experimentalApi: true },
  } });
}

// 対話画面の操作を代行せず、ローカルの app-server で同じ一時スレッドの次のターンを試す。
export async function controlCodex(io: Channel, api: Awaited<ReturnType<typeof endpoint>>, lab: Lab, scenario: Scenario) {
  const { send, lines } = io;
  let threadId: string | undefined;
  let resumed = false;
  let asked = false;
  let replied = false;
  initialize(io);
  for await (const line of lines) {
    const msg = JSON.parse(line);
    if (msg.error) break;
    if (msg.method === "item/tool/requestUserInput" && scenario === "question") {
      asked = true;
      send({ id: msg.id, result: { answers: { color: { answers: ["青"] } } } });
    } else if (msg.method === "item/completed" && scenario === "async-question" &&
        msg.params.item.delivery === "async" && msg.params.item.questions?.length) {
      asked = true;
      send({ id: 4, method: "turn/steer", params: { threadId, expectedTurnId: msg.params.turnId,
        input: [{ type: "text", text: "青" }] } });
    } else if (msg.id === 1) {
      send({ method: "initialized" });
      send({ id: 2, method: "thread/start", params: { cwd: lab.cwd, ephemeral: true } });
    } else if (msg.id === 2) {
      threadId = msg.result.thread.id;
      send({ id: 3, method: "turn/start", params: { threadId, input: [{ type: "text", text: "通知の試験" }] } });
    } else if (msg.id === 3 && scenario === "interrupt") {
      void api.firstRequest.then(() => send({ id: 4, method: "turn/interrupt", params: { threadId, turnId: msg.result.turn.id } }));
    } else if (msg.id === 6) {
      api.seen.listed = !!msg.result.data.find((s: { name: string }) => s.name === "board")?.tools.board_report;
      return replied && asked;
    } else if (msg.method === "turn/completed") {
      if (scenario === "async-question" && msg.params.turn.status === "completed") {
        // コードモードではモデル向けのツール一覧に個別の MCP 名が出ない。試験スレッドの登録を直接照合する。
        send({ id: 6, method: "mcpServerStatus/list", params: { threadId, serverName: "board" } });
        continue;
      }
      if (scenario !== "interrupt" || resumed) return (resumed || asked) && replied && msg.params.turn.status === "completed";
      if (msg.params.turn.status !== "interrupted") break;
      resumed = true;
      send({ id: 5, method: "turn/start", params: { threadId, cwd: lab.main, input: [{ type: "text", text: "再開の試験" }] } });
    } else if (msg.method === "item/completed" && msg.params.item.text === "試験終了") {
      replied = true;
    }
  }
  return false;
}

export async function interruptClaude({ send, lines }: Channel, first: Promise<void>) {
  const ask = (content: string) => send({ type: "user", message: { role: "user", content } });
  ask("中断の試験");
  void first.then(() => send({ type: "control_request", request_id: "probe", request: { subtype: "interrupt" } }));
  for await (const line of lines) {
    const msg = JSON.parse(line);
    if (msg.type === "control_response" && msg.response?.request_id === "probe") {
      if (msg.response.subtype !== "success") break;
      ask("再開の試験");
    }
    if (msg.type === "result" && msg.result === "試験終了") return true;
  }
  return false;
}
