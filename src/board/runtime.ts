import type { Tray } from "./browser-access.ts";
import { resolve } from "node:path";
import { lockWriter, openBoard } from "../git/database.ts";
import { databasePath } from "../git/storage.ts";
import { shareBoard } from "../cloud/local.ts";
import { assets, serve } from "./server.ts";
import { boardService } from "./service.ts";
import { settings } from "./settings.ts";
import type { Launcher } from "./startup.ts";

type Options = {
  file: string;
  config?: string | undefined;
  port: number;
  hosting?: string | undefined;
  control?: Launcher | undefined;
  dist?: string;
  tray?: ((path: string, hosting: string) => Tray) | undefined;
};

type Running = {
  server: Awaited<ReturnType<typeof serve>>;
  service: ReturnType<typeof boardService>;
};

// 端末と常駐で同じ保存先検査・ロックを使い、停止完了まで書き込み権を手放さない。
export async function runBoard(options: Options, ready: (running: Running) => Promise<void>) {
  const { file, port, hosting, control } = options;
  const config = settings(options.config ? resolve(options.config) : file === ":memory:" ? undefined : file + ".json");
  const path = databasePath(file, config.repositories, false);
  using writer = lockWriter(path);
  using db = openBoard(path);
  const service = boardService(db, config, undefined, file === ":memory:" ? {} : { root: file + ".hooks" });
  const sharing = hosting ? shareBoard(path, db, service) : undefined;
  let server: Running["server"] | undefined;
  try {
    server = await serve(service, port, assets(options.dist), sharing?.api, hosting, control,
      hosting ? options.tray?.(path, hosting) : undefined);
    service.watch();
    await ready({ service, server });
  } finally {
    sharing?.close();
    if (server) await server.close();
    else await service.close();
  }
}
