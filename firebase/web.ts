import { build } from "vite";
import { writeFileSync, readFileSync, copyFileSync } from "node:fs";
import { resolve, join } from "node:path";
import { boardOrigin, demo, demoOrigin, target, web } from "../src/cloud-contract/environment.ts";

export async function buildWeb(outDir: string, config: ReturnType<typeof web.parse> & { region: string }) {
  const { region, ...properties } = config;
  const client = web.parse(properties);
  target.parse({ region, projectId: client.projectId });
  const origin = client.projectId === demo ? demoOrigin : boardOrigin(client.authDomain);
  await build({
    logLevel: "error", configFile: false, envDir: false, publicDir: false, root: resolve("src/remote"),
    define: { __BOARD_WEB__: JSON.stringify(client), __BOARD_ORIGIN__: JSON.stringify(origin) },
    build: { outDir, emptyOutDir: true, sourcemap: false, rolldownOptions: {
      input: { main: resolve("src/remote/index.html"), manage: resolve("src/remote/manage.html"), sw: resolve("src/remote/sw.ts") },
      output: { entryFileNames: chunk => chunk.name === "sw" ? "sw.js" : "assets/[name]-[hash].js" },
      onLog(level, log, forward) {
        if (log.code === "MODULE_LEVEL_DIRECTIVE" && log.message.includes("lucide-react")) return;
        forward(level, log);
      },
    } },
  });
  writeFileSync(join(outDir, "board-config.json"), JSON.stringify({ ...client, region }));
  for (const asset of ["manifest.webmanifest", "board.svg"]) {
    copyFileSync(join("src/remote/public", asset), join(outDir, asset));
  }
}

if (import.meta.main) {
  const example = (k: string) => JSON.parse(readFileSync("docs/examples/firebase/firebase-" + k + ".example.json", "utf8"));
  await buildWeb(resolve("firebase/hosting/dist"), { ...example("web"), region: example("target").region });
}
