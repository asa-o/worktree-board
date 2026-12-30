import { announce, importTarget, launcher, openBrowser, reopen } from "./startup.ts";
import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { StorageError } from "../git/database.ts";
import { boardFile } from "../git/storage.ts";
import { runBoard } from "./runtime.ts";
import { configuredTarget } from "../cloud/credentials.ts";
import { boardOrigin } from "../cloud-contract/environment.ts";

async function start() {
  const { values } = parseArgs({ options: {
    open: { type: "boolean" }, "import-target": { type: "string" },
    local: { type: "boolean" }, share: { type: "boolean" }, animate: { type: "boolean" },
    db: { type: "string" }, config: { type: "string" }, port: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("画面  npm run board -- [--config <設定.json>] [--db <DB>] [--port <ポート番号>] [--animate] [--local]");
    console.log("--import-target <接続先.json> で初回取り込み、--open で起動中の画面を開きます（Windows）。");
    console.log("--animate で起動 URL を開いたブラウザの「状態の動き」をオンにします。");
    console.log("画面で登録や比較先を変更すると設定ファイルも更新されます。");
    console.log("Firebase の画面でデータ共有を切り替えます。--local は通信しないデバッグ起動です。");
    return;
  }
  const port = z.coerce.number().int().min(0).max(65535).parse(values.port ?? 47831);
  const file = boardFile(values.db);
  const windows = process.platform === "win32" && !values.local && file !== ":memory:";
  if (values["import-target"]) {
    if (!windows) throw new StorageError("接続先の取り込みには Windows の通常起動が必要です。");
    importTarget(values["import-target"]);
  }
  const debug = values.local || file === ":memory:";
  let hosting: string | undefined;
  if (!debug) {
    try {
      const target = configuredTarget();
      if (target?.boardDomain) hosting = boardOrigin(target.boardDomain);
    } catch { /* 設定不備でも手元の走査は継続する。 */ }
  }
  if (windows && values.open && hosting && await reopen(file, hosting)) return;
  let launch = "";
  const control = windows && hosting ? launcher(file, port, values.config && resolve(values.config), () => openBrowser(launch)) : undefined;
  await runBoard({ file, port, config: values.config, hosting, control }, async ({ server, service }) => {
    if (values.share) console.log("--share は不要です。画面で保存した共有状態を使います。");
    if (!hosting) console.log(debug ? "デバッグ起動です。Firebase には接続しません。" :
      "firebase-target.json の接続先と boardDomain を確認してください。デバッグ用の画面を開きます。");
    let forget: (() => void) | undefined;
    try {
      launch = server.launch + (values.animate ? "&motion=on" : "");
      if (control && hosting) {
        try { forget = announce(file, server.origin, control.proof, hosting); }
        catch { console.error("ショートカットからの呼び出しは利用できません。"); }
        if (values.open) control.open();
      }
      console.log("次の URL をブラウザで開いてください。認証情報を含むため共有しないでください。");
      console.log(launch);
      console.log("終了するには Ctrl+C を押してください。");
      void service.rescan({}).catch(() => console.error("初回の走査に失敗しました。画面から再取得してください。"));
      await new Promise<void>(done => {
        process.once("SIGINT", done);
        process.once("SIGTERM", done);
      });
    } finally { forget?.(); }
  });
}

start().catch(error => {
  const message = error instanceof StorageError ? error.message :
    error?.code === "EADDRINUSE" ? "このポートは使用中です。起動済みの画面または --port を確認してください。" :
    "起動できません。設定、DB、ビルド結果と --help を確認してください。";
  console.error(message);
  process.exitCode = 1;
});
