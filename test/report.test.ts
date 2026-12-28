import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync, readdirSync, rmdirSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { createLab } from "../src/probe/lab.ts";
import report from "./fixtures/report.json" with { type: "json" };

const script = join(import.meta.dirname, "../src/probe/report.ts");
const secret = "token=EXAMPLE_ONLY";

test("CLI は壊れた JSON の断片をエラーに含めない", () => {
  const result = spawnSync(process.execPath, [script], {
    input: '{"title":"' + secret, encoding: "utf8", windowsHide: true,
  });
  assert.equal(result.status, 1);
  assert.equal(result.stdout.trim(), "入力不備");
  assert.equal(result.stderr, "");
});

test("stdio MCP と CLI は同じ入力を検査し、試験報告の本文を保存・転記しない", async t => {
  const lab = createLab();
  t.after(lab.close);
  const client = new Client({ name: "contract-test", version: "0.1.0" });
  const transport = new StdioClientTransport({
    command: process.execPath, args: [script, "mcp", lab.root], cwd: lab.cwd,
    env: lab.env, stderr: "pipe",
  });
  let stderrBytes = 0;
  transport.stderr?.on("data", chunk => { stderrBytes += chunk.length; });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(tools.map(tool => tool.name), ["board_report"]);
    assert.equal(tools[0]?.inputSchema.additionalProperties, false);
    const call = (input: Record<string, unknown>) => client.callTool({ name: "board_report", arguments: input });
    for (const [input, valid] of [
      [{ ...report, [secret]: "値" }, false],
      [{ ...report, verification: { status: "failed", checked: secret } }, false],
      [{ ...report, expectedRevision: 0 }, false],
      [report, true],
    ] as const) {
      const cli = spawnSync(process.execPath, [script], {
        input: JSON.stringify(input), cwd: lab.cwd, env: lab.env, encoding: "utf8", windowsHide: true,
      });
      assert.equal(cli.status, valid ? 0 : 1);
      assert.equal(cli.stdout.trim(), valid ? "試験報告を確認" : "入力不備");
      assert.equal(cli.stderr, "");
      const result = await call(input);
      assert.equal(result.isError, !valid);
      assert.deepEqual(result.content, [{ type: "text", text: cli.stdout.trim() }]);
      assert.deepEqual(readdirSync(lab.data), valid ? ["report"] : []);
    }
    assert.equal(readFileSync(join(lab.data, "report"), "utf8"), "1");
  } finally {
    await client.close();
  }
  assert.equal(stderrBytes, 0);
});

test("保存先が停止した MCP は受理を返さない", async t => {
  const lab = createLab();
  t.after(lab.close);
  rmdirSync(lab.data);
  const client = new Client({ name: "offline-test", version: "0.1.0" });
  try {
    await client.connect(new StdioClientTransport({
      command: process.execPath, args: [script, "mcp", lab.root], cwd: lab.cwd, env: lab.env, stderr: "ignore",
    }));
    const result = await client.callTool({ name: "board_report", arguments: report });
    assert.equal(result.isError, true);
    assert.deepEqual(result.content, [{ type: "text", text: "送信失敗" }]);
  } finally {
    await client.close();
  }
});
