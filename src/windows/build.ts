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
const outdir = join("src-tauri", "runtime");
mkdirSync(outdir, { recursive: true });
execFileSync(join(process.env.SystemRoot!, "Microsoft.NET", "Framework64", "v4.0.30319", "csc.exe"),
  ["/nologo", "/codepage:65001", "/target:exe", "/platform:x64", "/optimize+", "/out:" + join(outdir, "board-link.exe"),
    join("src", "windows", "Link.cs")], { windowsHide: true, stdio: "inherit" });
copyFileSync(process.execPath, join(outdir, "board-node.exe"));
copyFileSync(join(dirname(process.execPath), "LICENSE"), join(outdir, "NODE-LICENSE.txt"));
const { metafile } = await bundle({
  entryPoints: ["src/windows/core.ts", "src/windows/helper.ts"],
  // jsonc-parser の UMD 版にはバンドル後に解決できない相対 require が残る。
  mainFields: ["module", "main"],
  platform: "node", target: "node24", format: "esm", bundle: true, metafile: true,
  outdir, outExtension: { ".js": ".mjs" }, legalComments: "inline",
});
const packages = new Set<string>();
function checkModule(path: string) {
  if (/(?:^|\/)(?:node_modules\/(?:@firebase|firebase)\/|src\/(?:cloud-contract\/environment|cloud\/credentials)\.ts$)/.test(path.replaceAll("\\", "/"))) {
    throw new Error("Windows 版にクラウド接続用のモジュールが含まれています。");
  }
}
// Markdown など画面だけが使う依存関係も配布時のライセンス一覧に含める。
await build({ root: "src/windows/view", configFile: false, publicDir: false,
  plugins: [{
    name: "board-notices",
    generateBundle(_, files) {
      for (const chunk of Object.values(files)) {
        if (chunk.type !== "chunk") continue;
        for (const id of chunk.moduleIds) {
          checkModule(id);
          const root = id.replaceAll("\\", "/").match(/\/(node_modules\/(?:@[^/]+\/)?[^/]+)/)?.[1];
          if (root) packages.add(root);
        }
      }
    },
  }],
  build: { rolldownOptions: web.build!.rolldownOptions!, outDir: resolve("src-tauri/web"), emptyOutDir: true } });
for (const file of Object.keys(metafile.inputs)) {
  checkModule(file);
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
