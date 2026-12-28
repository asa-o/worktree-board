import { appendFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { boardReport } from "../contracts.ts";
import { readJson } from "./input.ts";
import { isLab } from "./layout.ts";

function check(input: unknown, root?: string) {
  if (!boardReport.safeParse(input).success) return "入力不備";
  if (root) {
    try {
      if (!isLab(root)) return "送信失敗";
      appendFileSync(join(root, "data", "report"), "1");
    } catch {
      return "送信失敗";
    }
  }
  return "試験報告を確認";
}

async function serve(root: string) {
  const { Server } = await import("@modelcontextprotocol/sdk/server/index.js");
  const { StdioServerTransport } = await import("@modelcontextprotocol/sdk/server/stdio.js");
  const { ListToolsRequestSchema, CallToolRequestSchema } = await import("@modelcontextprotocol/sdk/types.js");
  const server = new Server({ name: "worktree-board-probe", version: "0.1.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [{
      name: "board_report",
      description: "接続試験専用。報告の形式を検査し、本文は保存しません。",
      inputSchema: { ...z.toJSONSchema(boardReport), type: "object" as const },
    }],
  }));
  // SDK に項目名や不正な値を含む検証エラーを返させない。
  server.setRequestHandler(CallToolRequestSchema, ({ params }) => {
    const result = check(params.name === "board_report" ? params.arguments : undefined, root);
    return { content: [{ type: "text", text: result }], isError: result !== "試験報告を確認" };
  });
  await server.connect(new StdioServerTransport(process.stdin, process.stdout, { maxBufferSize: 65536 }));
}

if (process.argv[2] === "mcp" && process.argv[3]) {
  await serve(process.argv[3]);
} else {
  const result = check(await readJson(process.stdin, 65536));
  console.log(result);
  if (result !== "試験報告を確認") process.exitCode = 1;
}
