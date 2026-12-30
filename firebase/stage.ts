import { randomUUID } from "node:crypto";
import { copyFileSync, existsSync, lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";
import { createInterface } from "node:readline/promises";
import { deploySettings } from "./config.ts";
import { databasePath } from "../src/git/storage.ts";
import { addPersonal, addWindows, type PersonalRelease } from "./windows.ts";
import { buildWeb } from "./web.ts";

const source = [
  "firebase.json", "firestore.indexes.json", "firestore.rules", "functions/package.json", "functions/package-lock.json",
  ...["automatic", "connect", "personal", "graphs", "timeline", "management", "viewers", "core", "delivery", "http", "index", "ingest", "maintenance", "notices", "owner", "snapshots", "subscriptions", "transport"]
    .map(k => "functions/lib/firebase/functions/src/" + k + ".js"),
  ...["contracts", "git/labels", "cloud-contract/environment", "cloud-contract/notices", "cloud-contract/owner",
    "cloud-contract/automatic", "cloud-contract/connect", "cloud-contract/personal", "cloud-contract/graph", "cloud-contract/progress", "cloud-contract/view", "cloud-contract/viewers", "cloud-contract/push", "cloud-contract/sync"].map(k => "functions/lib/src/" + k + ".js"),
];

export async function stage(root: string, project: string, inspect: (path: string) => Promise<void>, channel: "test" | "production" | PersonalRelease = "production") {
  const config = (name: string) => JSON.parse(
    readFileSync(join(root, "production", "firebase-" + name + ".json"), "utf8").replace(/^\uFEFF/, ""),
  );
  const values = deploySettings(project, config("target"), config("web"), config("server"));
  const dir = resolve(root, "staging");
  databasePath(join(dir, "probe"), [], false);
  const parent = realpathSync.native(dir);
  const name = randomUUID(), path = join(parent, name);
  mkdirSync(path);
  try {
    for (const item of source) {
      const file = resolve("firebase", item);
      if (!lstatSync(file).isFile()) throw new Error();
      mkdirSync(dirname(join(path, item)), { recursive: true });
      copyFileSync(file, join(path, item));
    }
    const env = Object.entries(values.env).map(([k, v]) => k + "=" + v).join("\n") + "\n";
    writeFileSync(join(path, "functions", ".env." + project), env, { flag: "wx" });
    await buildWeb(join(path, "hosting/dist"), values.client);
    const out = join(path, "hosting/dist");
    const headers = JSON.parse(readFileSync(join(path, "firebase.json"), "utf8")).hosting.headers;
    if (!headers.some((rule: { source: string; headers: {key: string; value: string}[] }) =>
      rule.source === "/updates/**" && rule.headers.some(h => h.key === "Cache-Control" && h.value === "no-cache, must-revalidate"))) {
      throw new Error("更新情報の再検証が必要です。");
    }
    addWindows(join(root, "production"), values.target, out, values.windowsRequired, channel === "test" ? "test" : "production");
    if (channel !== "test") addPersonal(join(root, "personal"), values.target, out,
      channel === "production" ? undefined : channel);
    await inspect(path);
  } finally {
    if (existsSync(path) && dirname(path) === parent && basename(path) === name && realpathSync.native(path) === path) {
      rmSync(path, { recursive: true, maxRetries: 5 });
    }
  }
}

if (import.meta.main) {
  try {
    const { values } = parseArgs({ options: { project: { type: "string" } } });
    if (!values.project || !process.env.LOCALAPPDATA || !process.stdin.isTTY) throw new Error();
    const root = join(process.env.LOCALAPPDATA, "WorktreeBoard/firebase");
    await stage(root, values.project, async path => {
      const input = createInterface({ input: process.stdin, output: process.stdout });
      const abort = new AbortController();
      const stop = () => abort.abort();
      process.once("SIGTERM", stop);
      input.once("SIGINT", stop);
      try {
        console.log("配備用の一時領域を作成しました。自動配備は行いません。");
        console.log("保存先　%LOCALAPPDATA%\\WorktreeBoard\\firebase\\staging\\" + basename(path));
        await input.question("確認が終わったら Enter で一時領域を削除します。", { signal: abort.signal });
      } finally { input.close(); process.off("SIGTERM", stop); }
    });
  } catch {
    console.error("準備を中断しました。設定の一致と一時領域の残りを確認してください。");
    process.exitCode = 1;
  }
}
