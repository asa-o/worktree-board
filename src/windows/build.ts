import { execFileSync } from "node:child_process";
import { copyFileSync, mkdirSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { build as bundle } from "esbuild";
import { build } from "vite";
import web from "../ui/vite.config.ts";

if (process.platform !== "win32" || process.arch !== "x64" ||
    !/^24\.(1[2-9]|[2-9]\d)\./.test(process.versions.node)) {
  throw new Error("Windows x64 用の Node.js 24.12 以上の 24 系を使ってください。");
}
const outdir = "src-tauri/runtime";
mkdirSync(outdir, { recursive: true });
copyFileSync(process.execPath, join(outdir, "board-node.exe"));
copyFileSync(join(dirname(process.execPath), "LICENSE"), join(outdir, "NODE-LICENSE.txt"));
const { metafile } = await bundle({
  entryPoints: ["src/windows/core.ts", "src/windows/helper.ts"],
  // jsonc-parser の UMD 版にはバンドル後に解決できない相対 require が残る。
  mainFields: ["module", "main"],
  // Firestore の Node 向け依存が CommonJS から標準モジュールを解決する。
  banner: { js: 'import { createRequire as nodeRequire } from "node:module"; const require = nodeRequire(import.meta.url);' },
  platform: "node", target: "node24", format: "esm", bundle: true, metafile: true,
  outdir, outExtension: { ".js": ".mjs" }, legalComments: "inline",
});
const packages = new Set<string>();
// Markdown など画面だけが使う依存関係も配布時のライセンス一覧に含める。
await build({ root: "src/windows/view", configFile: false, publicDir: false,
  plugins: [{
    name: "board-notices",
    generateBundle(_, files) {
      for (const chunk of Object.values(files)) {
        if (chunk.type !== "chunk") continue;
        for (const id of chunk.moduleIds) {
          const root = id.replaceAll("\\", "/").match(/\/(node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1];
          if (root) packages.add(root);
        }
      }
    },
  }],
  build: { rolldownOptions: web.build!.rolldownOptions!, outDir: resolve("src-tauri/web"), emptyOutDir: true } });
for (const file of Object.keys(metafile.inputs)) {
  const root = file.match(/^(.*node_modules\/(?:@[^/]+\/)?[^/]+)\//)?.[1];
  if (root) packages.add(root);
}
const notices = [...packages].sort().map(root => {
  const { name, version, license } = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
  const files = readdirSync(root).filter(f => /^(licen[cs]e|notice)([.-].*)?$/i.test(f));
  return [name + " " + version + " (" + license + ")", ...files.map(f => readFileSync(join(root, f), "utf8"))].join("\n");
});
writeFileSync(join(outdir, "NOTICE.txt"), notices.join("\n\n"));
execFileSync(process.execPath, ["node_modules/@tauri-apps/cli/tauri.js", "icon", "src/remote/public/board.svg",
  "-o", "src-tauri/icons"], { windowsHide: true, stdio: "pipe" });
