import { resolve } from "node:path";
import { parseArgs } from "node:util";
import { z } from "zod";
import { lockWriter, openBoard, StorageError } from "../git/database.ts";
import { boardFile, databasePath } from "../git/storage.ts";
import { serve } from "./server.ts";
import { boardService } from "./service.ts";
import { settings } from "./settings.ts";
import { configuredTarget } from "../cloud/credentials.ts";
import { shareBoard } from "../cloud/local.ts";

async function start() {
  const { values } = parseArgs({ options: {
    local: { type: "boolean" }, share: { type: "boolean" }, animate: { type: "boolean" },
    db: { type: "string" }, config: { type: "string" }, port: { type: "string" }, help: { type: "boolean" },
  } });
  if (values.help) {
    console.log("画面  npm run board -- [--config <設定.json>] [--db <DB>] [--port <ポート番号>] [--animate] [--local]");
    console.log("--animate で起動 URL を開いたブラウザの「状態の動き」をオンにします。");
    console.log("画面で登録や比較先を変更すると設定ファイルも更新されます。");
    console.log("Firebase の画面でデータ共有を切り替えます。--local は通信しないデバッグ起動です。");
    return;
  }
  const port = z.coerce.number().int().min(0).max(65535).parse(values.port ?? 47831);
  const file = boardFile(values.db);
  const config = settings(values.config ? resolve(values.config) : file === ":memory:" ? undefined : file + ".json");
  const path = databasePath(file, config.repositories, false);
  using writer = lockWriter(path);
  const db = openBoard(path);
  try {
    const service = boardService(db, config, undefined, file === ":memory:" ? {} : { root: file + ".hooks" });
    const debug = values.local || path === ":memory:";
    let hosting: string | undefined;
    if (!debug) {
      try {
        const target = configuredTarget();
        if (target) hosting = "https://" + target.projectId + ".firebaseapp.com";
      } catch { /* 設定不備でも手元の走査は継続する。 */ }
    }
    if (values.share) console.log("--share は不要です。画面で保存した共有状態を使います。");
    if (!hosting) console.log(debug ? "デバッグ起動です。Firebase には接続しません。" :
      "firebase-target.json が未設定または不正です。デバッグ用の画面を開きます。");
    const sharing = hosting ? shareBoard(path, db, service) : undefined;
    const server = await serve(service, port, undefined, sharing?.api, hosting).catch(error => {
      sharing?.close();
      throw error;
    });
    try {
      service.watch();
      console.log("次の URL をブラウザで開いてください。認証情報を含むため共有しないでください。");
      console.log(server.launch + (values.animate ? "&motion=on" : ""));
      console.log("終了するには Ctrl+C を押してください。");
      void service.rescan({}).catch(() => console.error("初回の走査に失敗しました。画面から再取得してください。"));
      await new Promise<void>(done => {
        process.once("SIGINT", done);
        process.once("SIGTERM", done);
      });
    } finally { sharing?.close(); await server.close(); }
  } finally {
    db.close();
  }
}

start().catch(error => {
  const message = error instanceof StorageError ? error.message :
    error?.code === "EADDRINUSE" ? "このポートは使用中です。起動済みの画面または --port を確認してください。" :
    "起動できません。設定、DB、ビルド結果と --help を確認してください。";
  console.error(message);
  process.exitCode = 1;
});
