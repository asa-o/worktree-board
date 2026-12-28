import { defineConfig } from "vite";

export default defineConfig({
  build: {
    outDir: "../../dist",
    emptyOutDir: true,
    rolldownOptions: {
      onLog(level, log, forward) {
        // 全画面をブラウザで描画するので、アイコンのサーバー向け境界指定は不要。
        if (log.code === "MODULE_LEVEL_DIRECTIVE" && log.message.includes("lucide-react") &&
          log.message.includes("use client")) return;
        forward(level, log);
      },
    },
  },
});
