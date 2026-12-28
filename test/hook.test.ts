import assert from "node:assert/strict";
import { test } from "node:test";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, rmdirSync, symlinkSync } from "node:fs";
import { join } from "node:path";
import { createLab, type Lab } from "../src/probe/lab.ts";
import { fields } from "../src/probe/layout.ts";
import claude from "./fixtures/claude.json" with { type: "json" };
import codex from "./fixtures/codex.json" with { type: "json" };

const hook = join(import.meta.dirname, "../src/probe/hook.ts");

function invoke(lab: Lab, product: string, input: unknown) {
  const result = spawnSync(process.execPath, [hook, product, lab.root], {
    cwd: lab.cwd, env: lab.env, encoding: "utf8", timeout: 5000, windowsHide: true,
    input: typeof input === "string" ? input : JSON.stringify(input),
  });
  assert.equal(result.status, 0);
  assert.equal(result.stderr, "");
  return result.stdout;
}

test("同一先端の通常と追加の Git を作り、試験用ホームだけを使う", t => {
  const lab = createLab();
  t.after(lab.close);
  for (const cwd of [lab.main, lab.cwd]) {
    const head = execFileSync("git", ["rev-parse", "HEAD"], { cwd, env: lab.env, encoding: "utf8" });
    assert.equal(head.trim(), lab.head);
  }
  for (const key of ["CODEX_HOME", "CLAUDE_CONFIG_DIR", "HOME", "USERPROFILE"] as const) {
    assert.ok(lab.env[key].startsWith(lab.root));
  }
  assert.equal("OPENAI_API_KEY" in lab.env || "ANTHROPIC_API_KEY" in lab.env, false);
});

for (const [product, sample] of Object.entries({ claude, codex })) {
  test(product + " の観測は通知名・キーの有無・時間だけ。入力を追加指示にも転記しない", t => {
    const lab = createLab();
    t.after(lab.close);
    const secret = "TEST_ONLY_token=sample";
    const payload = { ...sample, cwd: lab.cwd, prompt: secret, session_id: secret, tool_input: { command: secret } };
    const answer = JSON.parse(invoke(lab, product, payload));
    assert.deepEqual(Object.keys(answer), ["hookSpecificOutput"]);
    assert.equal(answer.hookSpecificOutput.hookEventName, "UserPromptSubmit");
    assert.match(answer.hookSpecificOutput.additionalContext, /board_report.*turnRef=turn_[0-9a-f-]{36}$/);
    const next = JSON.parse(invoke(lab, product, { ...sample, cwd: lab.cwd }));
    assert.notEqual(next.hookSpecificOutput.additionalContext, answer.hookSpecificOutput.additionalContext);

    for (const name of ["Stop", "PermissionRequest", "PostToolUse"]) {
      assert.equal(invoke(lab, product, {
        ...payload, cwd: lab.main, hook_event_name: name, last_assistant_message: secret, tool_response: secret,
      }), "");
    }
    assert.deepEqual(readdirSync(lab.data).sort(), ["linked.jsonl", "main.jsonl"]);
    const linked = readFileSync(join(lab.data, "linked.jsonl"), "utf8");
    const main = readFileSync(join(lab.data, "main.jsonl"), "utf8");
    for (const hidden of [secret, lab.root, sample.session_id, sample.prompt, "demo-turn"]) {
      assert.ok(!(linked + main + JSON.stringify(answer)).includes(hidden));
    }
    const records = linked.trim().split("\n").map(line => JSON.parse(line));
    assert.equal(records.length, 2);
    for (const row of records) {
      assert.deepEqual(Object.keys(row).sort(), ["elapsedMs", "keys", "name"]);
      assert.ok(Number.isFinite(row.elapsedMs) && row.elapsedMs >= 0);
      assert.equal(row.name, "UserPromptSubmit");
      assert.deepEqual(row.keys, Object.fromEntries(fields.map(key => [key, Object.hasOwn(sample, key)])));
    }
    assert.deepEqual(main.trim().split("\n").map(line => JSON.parse(line).name), ["Stop", "PermissionRequest", "PostToolUse"]);
  });
}

test("未登録・似た名前・入れ子の Git・未対応通知は捨てる", t => {
  const lab = createLab();
  t.after(lab.close);
  const sibling = lab.linked + "別";
  const nested = join(lab.cwd, "別のリポジトリ");
  mkdirSync(sibling);
  mkdirSync(join(nested, ".git"), { recursive: true });
  for (const cwd of [sibling, nested, lab.root, "配下", "", undefined, 0]) {
    assert.equal(invoke(lab, "claude", { ...claude, cwd }), "");
  }
  assert.equal(invoke(lab, "other", { ...claude, cwd: lab.cwd }), "");
  assert.equal(invoke(lab, "codex", { ...codex, cwd: lab.cwd, hook_event_name: "架空の秘密" }), "");
  assert.deepEqual(readdirSync(lab.data), []);
});

test("対象外につながるリンクをたどった観測は捨てる", t => {
  const lab = createLab();
  t.after(lab.close);
  const sibling = lab.linked + "別";
  const link = join(lab.cwd, "外部");
  mkdirSync(sibling);
  try {
    symlinkSync(sibling, link, process.platform === "win32" ? "junction" : "dir");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== "EPERM") throw error;
    return t.skip("この環境では試験用リンクを作成できません");
  }
  assert.equal(invoke(lab, "claude", { ...claude, cwd: link }), "");
  assert.deepEqual(readdirSync(lab.data), []);
});

test("壊れた入力・上限超過・セッション欠落・保存先停止でも回答や承認を制御しない", t => {
  const lab = createLab();
  t.after(lab.close);
  const payload = { ...claude, cwd: lab.cwd };
  for (const input of ['{"prompt":"秘密', null, { ...payload, prompt: "x".repeat(1024 * 1024) }]) {
    assert.equal(invoke(lab, "claude", input), "");
  }
  assert.deepEqual(readdirSync(lab.data), []);
  assert.equal(invoke(lab, "claude", { ...payload, session_id: undefined }), "");
  assert.equal(JSON.parse(readFileSync(join(lab.data, "linked.jsonl"), "utf8")).keys.session_id, false);

  const stopped = createLab();
  t.after(stopped.close);
  rmdirSync(stopped.data);
  assert.equal(invoke(stopped, "claude", { ...claude, cwd: stopped.cwd }), "");
});
