import { build } from "vite";
import { writeFileSync, readFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { target, web } from "../src/cloud-contract/environment.ts";

export async function buildWeb(outDir: string, config: ReturnType<typeof web.parse> & { region: string }) {
  const { region, ...properties } = config;
  const client = web.parse(properties);
  target.parse({ region, projectId: client.projectId });
  await build({
    configFile: false, envDir: false, root: resolve("src/remote"),
    define: { __BOARD_WEB__: JSON.stringify(client) },
    build: { outDir, emptyOutDir: true, sourcemap: false, rolldownOptions: {
      input: { main: resolve("src/remote/index.html"), sw: resolve("src/remote/sw.ts") },
      output: { entryFileNames: chunk => chunk.name === "sw" ? "sw.js" : "assets/[name]-[hash].js" },
      onLog(level, log, forward) {
        if (log.code === "MODULE_LEVEL_DIRECTIVE" && log.message.includes("lucide-react")) return;
        forward(level, log);
      },
    } },
  });
  writeFileSync(join(outDir, "board-config.json"), JSON.stringify({ ...client, region }));
}

if (import.meta.main) {
  const example = (k: string) => JSON.parse(readFileSync("docs/examples/firebase/firebase-" + k + ".example.json", "utf8"));
  await buildWeb(resolve("firebase/hosting/dist"), { ...example("web"), region: example("target").region });
}
