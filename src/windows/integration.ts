import { randomUUID } from "node:crypto";
import { readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { integration } from "../activity/install.ts";
import type { Source } from "../contracts.ts";
import { localPath } from "../git/storage.ts";

// WebView には対象のパスを指定させず、製品ごとの設定元だけを使う。
function settingsFile(product: Source, kind: "hooks" | "mcp") {
  const codex = product === "codex";
  const root = (codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR) ||
    join(homedir(), codex ? ".codex" : ".claude");
  if (!localPath(root)) throw new Error();
  return join(root, kind === "hooks" ? codex ? "hooks.json" : "settings.json" :
    codex ? "config.toml" : "worktree-board-mcp.json");
}

export function agentSettings(db: string) {
  let pending: { token: string; code: string; product: Source; kind: "hooks" | "mcp"; remove: string | undefined } | undefined;
  const helper = join(import.meta.dirname, "helper.mjs");
  let expiry: NodeJS.Timeout | undefined;
  function clear() {
    clearTimeout(expiry);
    pending = undefined;
  }
  return {
    preview(product: Source, kind: "hooks" | "mcp", backup?: string) {
      clear();
      const file = settingsFile(product, kind);
      const remove = backup ? join(dirname(file), backup) : undefined;
      const plan = integration(product, kind, file, db, remove, helper);
      const backups = readdirSync(dirname(file)).filter(name => name.startsWith(basename(file) + ".wtb-") &&
        /^[a-f0-9]{32}-[a-f0-9-]{36}\.bak$/.test(name.slice(basename(file).length + 5)));
      const { code, ...preview } = plan.preview;
      if (code && !preview.review.length) {
        // 設定本文を確認の待機中に保持しない。適用時に控えも含めて再照合する。
        pending = { token: randomUUID(), code, product, kind, remove };
        expiry = setTimeout(clear, 300000).unref();
      }
      return { ...preview, backups, token: pending?.token };
    },
    apply(token: string) {
      const plan = pending;
      clear();
      if (!plan || plan.token !== token) throw new Error();
      const { product, kind, remove, code } = plan;
      return integration(product, kind, settingsFile(product, kind), db, remove, helper).apply(code);
    },
  };
}

export type Preview = ReturnType<ReturnType<typeof agentSettings>["preview"]>;
