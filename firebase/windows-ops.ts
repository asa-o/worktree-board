import { execFileSync } from "node:child_process";
import { randomBytes, randomUUID } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { publish, readFile } from "../src/activity/files.ts";
import { configuredTarget, dpapi, hash } from "../src/cloud/credentials.ts";
import { loginConfig } from "../src/windows/probe/google.ts";
import { readerTarget } from "../src/windows/connection.ts";
import { server } from "./config.ts";
import { stage } from "./stage.ts";

function checkedTarget() {
  const local = process.env.LOCALAPPDATA!;
  const root = join(local, "WorktreeBoard", "firebase");
  const t = configuredTarget(local)!;
  const s = server.parse(readFile(join(root, "production", "firebase-server.json"), 16384));
  if (!s.ownerUid || loginConfig(local).app.projectId !== t.projectId ||
      !s.serviceAccounts.owner.endsWith("@" + t.projectId + ".iam.gserviceaccount.com")) throw new Error();
  return { root, target: t, owner: s.ownerUid };
}

async function main() {
  const op = process.argv[2];
  if (process.argv.length !== 3 || !["check", "deploy", "update-api", "init", "verify"].includes(op!)) throw new Error();
  const { root, target, owner } = checkedTarget();
  const { projectId, region } = target;
  const cwd = join(root, "windows");
  const token = execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command",
    "gcloud.cmd auth print-access-token"], { cwd, windowsHide: true, stdio: "pipe", encoding: "utf8", timeout: 30000 }).trim();
  if (!token || /\s/.test(token)) throw new Error();
  const get = async (url: string, body?: unknown) => {
    const r = await fetch(url, { redirect: "error", headers: { Authorization: "Bearer " + token,
      "x-goog-user-project": projectId, "Content-Type": "application/json" },
      ...(body ? { method: "POST", body: JSON.stringify(body) } : {}), signal: AbortSignal.timeout(30000) });
    if (!r.ok) {
      const reason = (await r.json().catch(() => null))?.error?.details?.[0]?.reason;
      console.log("管理 API の応答", r.status, /^[A-Z_]+$/.test(reason) ? reason : "");
      throw new Error();
    }
    return r.json();
  };
  const rules = "https://firebaserules.googleapis.com/v1/";
  const release = await get(rules + "projects/" + projectId + "/releases/cloud.firestore");
  if (!release.rulesetName.startsWith("projects/" + projectId + "/rulesets/")) throw new Error();
  const files = (await get(rules + release.rulesetName)).source.files;
  const normalize = (text: string) => text.replace(/\/\/[^\n]*/g, "").replace(/\s/g, "");
  const matches = (name: string) => files.length === 1 &&
    normalize(files[0].content) === normalize(readFileSync("firebase/" + name + ".rules", "utf8"));
  const deployed = matches("windows");
  if (!deployed && !matches("firestore")) { console.log("現在の Rules と差があります。配備を中止しました。"); throw new Error(); }
  console.log(deployed ? "Windows 用 Rules と一致" : "従来の直接アクセス拒否を確認");
  if (op === "check") return;
  if (op === "deploy" || op === "update-api") {
    if (op === "update-api" && !deployed) throw new Error();
    await stage(root, projectId, async path => {
      const modules = join(dirname(process.execPath), "node_modules");
      const invoke = (args: string[]) => {
        try {
          execFileSync(process.execPath, args, { cwd: path, windowsHide: true, stdio: "pipe", timeout: 600000,
            env: { ...process.env, CI: "true", FIREBASE_CLI_DISABLE_UPDATE_CHECK: "1" } });
        } catch (e) {
          const error = e as { stdout?: Buffer; stderr?: Buffer };
          const log = String(error.stdout) + String(error.stderr);
          for (const label of ["permission", "denied", "unauthenticated", "billing", "not found", "missing",
            "timeout", "429", "403", "401", "failed to load", "npm error", "credentials", "precondition",
            "outdated", "invoker", "service account", "quota", "network", "ECONN", "fetch failed"]) {
            if (log.toLowerCase().includes(label.toLowerCase())) console.log("診断項目", label);
          }
          throw new Error();
        }
      };
      console.log("配備用の依存関係を準備中");
      invoke([join(modules, "npm/bin/npm-cli.js"), "--prefix", "functions", "ci", "--ignore-scripts",
        "--no-audit", "--no-fund", "--prefer-offline"]);
      console.log(op === "update-api" ? "Windows 専用関数を更新中" : "Windows 専用関数と Rules を配備中");
      invoke([join(modules, "firebase-tools/lib/bin/firebase.js"), "deploy", "--project", projectId, "--non-interactive",
        "--only", op === "update-api" ? "functions:windowsApi" : "functions:windowsApi,firestore:rules"]);
      console.log("配備コマンドが完了しました");
    }, true);
    return;
  }
  if (!deployed) throw new Error();
  const f = await get("https://cloudfunctions.googleapis.com/v2/projects/" + projectId + "/locations/" + region + "/functions/windowsApi");
  const config = f.serviceConfig;
  if (f.state !== "ACTIVE" || f.environment !== "GEN_2" || config.maxInstanceCount !== 1 ||
      (config.minInstanceCount ?? 0) !== 0 || config.maxInstanceRequestConcurrency !== 1 ||
      !["0.25", "250m"].includes(config.availableCpu) || !["256Mi", "256M"].includes(config.availableMemory) ||
      config.environmentVariables.BOARD_OWNER_UID !== owner) throw new Error();
  const res = await fetch("https://" + region + "-" + projectId + ".cloudfunctions.net/windowsApi", {
    method: "POST", redirect: "error", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ boardId: randomUUID(), action: { op: "info" } }), signal: AbortSignal.timeout(30000),
  });
  if (res.status !== 401 || res.headers.get("X-Board-Windows") !== "2" || (await res.json()).ok !== false) throw new Error();
  console.log("関数の起動・割り当て・未認証拒否を確認");
  const reader = join(cwd, "reader.json"), bootstrap = join(cwd, "bootstrap.dpapi");
  const database = "projects/" + projectId + "/databases/(default)/documents";
  const api = "https://firestore.googleapis.com/v1/" + database;
  if (op === "init" && !existsSync(reader)) {
    // 初期化の応答を失っても、別のボードを作らず同じ ID と初回コードを照合する。
    const pending = join(cwd, "reader-pending.json");
    const previous = existsSync(pending) ? readerTarget.parse(readFile(pending, 4096)) : undefined;
    if (previous ? previous.projectId !== projectId || !existsSync(bootstrap) : existsSync(bootstrap)) throw new Error();
    const boardId = previous?.boardId ?? randomUUID();
    const code = previous ? dpapi(readFileSync(bootstrap), false).toString() : randomBytes(32).toString("base64url");
    const name = database + "/boardsV3/" + boardId;
    const create = (suffix: string, fields: object) => ({ update: { name: name + suffix, fields }, currentDocument: { exists: false } });
    const v = { integerValue: "3" }, revision = { integerValue: "1" }, enabled = { booleanValue: true };
    if (!previous) {
      writeFileSync(bootstrap, dpapi(Buffer.from(code), true), { flag: "wx", flush: true });
      writeFileSync(pending, JSON.stringify({ v: 3, projectId, boardId }), { flag: "wx", flush: true });
    }
    const saved = previous && await get(api + ":batchGet", { documents: [name] });
    if (saved && saved[0]?.found) {
      const fields = saved[0].found.fields;
      if (fields.ownerUid.stringValue !== owner || fields.bootstrap.stringValue !== hash(code)) throw new Error();
    } else await get(api + ":commit", { writes: [
      create("", { v, revision, enabled, first: enabled, ownerUid: { stringValue: owner },
        bootstrap: { stringValue: hash(code) }, matchKey: { stringValue: randomBytes(32).toString("base64url") } }),
      create("/members/" + owner, { enabled, role: { stringValue: "owner" },
        expiresAt: { timestampValue: new Date(Date.now() + 365 * 86400000).toISOString() } }),
      create("/directory/current", { v, revision, slots: { arrayValue: { values: [] } } }),
    ] });
    publish(reader, { v: 3, projectId, boardId });
    console.log("新規ボードの初期化と初回コードの保護が完了しました");
  }
  if (!existsSync(reader)) { console.log("初期設定前"); return; }
  const r = readerTarget.parse(readFile(reader, 4096));
  if (r.projectId !== projectId) throw new Error();
  const base = api + "/boardsV3/" + r.boardId;
  const [b, d, m] = await Promise.all([get(base), get(base + "/directory/current"), get(base + "/members/" + owner)]);
  if (b.fields.ownerUid.stringValue !== owner || !m.fields.enabled.booleanValue ||
      d.fields.revision.integerValue !== b.fields.revision.integerValue ||
      b.fields.first.booleanValue && b.fields.bootstrap.stringValue !== hash(dpapi(readFileSync(bootstrap), false).toString())) throw new Error();
  console.log("ボードと目録・固定所有者・初回設定を確認");
}
if (import.meta.main) main().catch(() => { console.error("Windows 版の運用処理を停止しました。"); process.exitCode = 1; });
