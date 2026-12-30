import { planVersionCleanup } from "./versions.ts";
import { savedLocation } from "../src/board/migration.ts";
import { join } from "node:path";
import { resident } from "../src/board/resident.ts";

// ビルド時だけに確定する。環境変数や Web からの接続先指定は受け取らない。
declare const __WITH_PROFILE__: boolean;
declare const __PERSONAL__: boolean;
declare const __BOARD_TARGET__: string;
const bundled = __BOARD_TARGET__;
declare const __DISTRIBUTION__: boolean;
const update: { check?: string } | undefined = __DISTRIBUTION__ ? {} : undefined;
if (update && process.argv.length === 4 && process.argv[2] === "--trial") {
  update.check = process.argv[3]!;
  process.argv.length = 2;
}
if (__WITH_PROFILE__ && process.argv.length === 2) {
  try {
    const options = savedLocation(process.env.LOCALAPPDATA!);
    if (!options) throw new Error();
    process.argv.push("--db", options.file, "--port", String(options.port));
    if (options.config) process.argv.push("--config", options.config);
  } catch {
    process.stdout.write("startup-failed\n");
    process.exit(1);
  }
}
if (__PERSONAL__ && !update?.check) {
  try { planVersionCleanup(import.meta.dirname)(); } catch { /* 使用中の旧版は次の起動時に確認する。 */ }
}
await resident(join(import.meta.dirname, "dist"), bundled ? JSON.parse(bundled) : undefined, update);
