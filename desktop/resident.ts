import { join } from "node:path";
import { resident } from "../src/board/resident.ts";

// ビルド時だけに確定する。環境変数や Web からの接続先指定は受け取らない。
declare const __BOARD_TARGET__: string;
const bundled = __BOARD_TARGET__;
await resident(join(import.meta.dirname, "dist"), bundled ? JSON.parse(bundled) : undefined);
