import { randomUUID } from "node:crypto";
import { existsSync, readdirSync } from "node:fs";
import { homedir } from "node:os";
import { basename, dirname, join } from "node:path";
import { integration } from "../activity/install.ts";
import { changedSetting, saveIssue, type SaveIssue } from "../activity/replace.ts";
import type { Source } from "../contracts.ts";
import { localPath } from "../git/storage.ts";

type Kind = "hooks" | "mcp" | "userMcp";
type Scope = "all" | Source;
type Plan = ReturnType<typeof integration>;
type Entry = { product: Source; kind: Kind; file: string; state: "ready" | "add" | "switch" | "review"; disabled: boolean };
export type Connection = { entries: Entry[]; token?: string };
export type ConnectionResult = { state: "saved" | "restored" | "incomplete"; backups: string[]; failed: string[];
  issue?: { file: string; reason: SaveIssue } };

// WebView には対象のパスを指定させず、製品ごとの設定元だけを使う。
function settingsFile(product: Source, kind: Kind) {
  const codex = product === "codex";
  const root = (codex ? process.env.CODEX_HOME : process.env.CLAUDE_CONFIG_DIR) ||
    join(homedir(), codex ? ".codex" : ".claude");
  if (!localPath(root)) throw new Error();
  if (kind === "userMcp") {
    if (codex) throw new Error();
    return join(process.env.CLAUDE_CONFIG_DIR || homedir(), ".claude.json");
  }
  return join(root, kind === "hooks" ? codex ? "hooks.json" : "settings.json" :
    codex ? "config.toml" : "worktree-board-mcp.json");
}

// 適用の途中でも、ほかのプロセスが書き換えたファイルは巻き戻さない。
export function applyConnection(plans: Plan[]): ConnectionResult {
  const saved: Plan[] = [], backups: string[] = [], failed: string[] = [];
  let file = "";
  if (plans.some(p => p.preview.review.length || !p.current())) throw new Error();
  try {
    for (const plan of plans) {
      if (!plan.preview.code) continue;
      file = basename(plan.preview.file);
      plan.apply(plan.preview.code, name => backups.push(name));
      saved.push(plan);
    }
    for (const plan of plans) {
      file = basename(plan.preview.file);
      if (!plan.installed()) throw changedSetting();
    }
    return { state: "saved", backups, failed };
  } catch (error) {
    for (const plan of saved.reverse()) {
      try { plan.rollback(); }
      catch { failed.push(plan.preview.file); }
    }
    return { state: failed.length ? "incomplete" : "restored", backups, failed, issue: { file, reason: saveIssue(error) } };
  }
}

export function agentSettings(db: string) {
  type Pending = { token: string; code: string };
  let pending: (Pending & { product: Source; kind: Kind; remove: string | undefined }) | undefined;
  let batch: (Pending & { scope: Scope }) | undefined;
  const helper = join(import.meta.dirname, "helper.mjs");
  let expiry: NodeJS.Timeout | undefined, batchExpiry: NodeJS.Timeout | undefined;
  function inspect(scope: Scope) {
    const entries: Entry[] = [], plans: Plan[] = [];
    for (const product of ["codex", "claude"] as const) {
      if (scope !== "all" && product !== scope) continue;
      const kinds: Kind[] = product === "codex" ? ["hooks", "mcp"] : ["hooks", "userMcp", "mcp"];
      for (const kind of kinds) {
        const file = settingsFile(product, kind);
        try {
          const plan = integration(product, kind === "hooks" ? "hooks" : "mcp", file, db, undefined, helper, true);
          const { review, code, disabled } = plan.preview;
          // 以前の --mcp-config 専用ファイルは既存の登録だけを更新する。
          if (product === "claude" && kind === "mcp" && !plan.switching && code && !review.length) continue;
          plans.push(plan);
          entries.push({ product, kind, file, disabled, state: review.length ? "review" :
            plan.switching ? "switch" : code ? "add" : "ready" });
        } catch {
          entries.push({ product, kind, file, state: "review", disabled: false });
        }
      }
    }
    const code = !entries.some(e => e.state === "review") && plans.some(p => p.preview.code) ?
      plans.map(p => p.fingerprint).join() : null;
    return { entries, plans, code };
  }
  return {
    connect(scope: Scope): Connection {
      clearTimeout(batchExpiry);
      batch = undefined;
      const { entries, code } = inspect(scope);
      if (!code) return { entries };
      batch = { token: randomUUID(), scope, code };
      batchExpiry = setTimeout(() => { batch = undefined; }, 300000).unref();
      return { entries, token: batch.token };
    },
    preview(product: Source, kind: Kind, backup?: string) {
      clearTimeout(expiry);
      pending = undefined;
      const file = settingsFile(product, kind);
      const remove = backup ? join(dirname(file), backup) : undefined;
      const plan = integration(product, kind === "hooks" ? "hooks" : "mcp", file, db, remove, helper);
      const backups = (existsSync(dirname(file)) ? readdirSync(dirname(file)) : []).filter(name => name.startsWith(basename(file) + ".wtb-") &&
        /^[a-f0-9]{32}-[a-f0-9-]{36}\.bak$/.test(name.slice(basename(file).length + 5)));
      const { code, ...preview } = plan.preview;
      if (code && !preview.review.length) {
        // 設定本文を確認の待機中に保持しない。適用時に控えも含めて再照合する。
        pending = { token: randomUUID(), code, product, kind, remove };
        expiry = setTimeout(() => { pending = undefined; }, 300000).unref();
      }
      return { ...preview, backups, token: pending?.token };
    },
    apply(token: string) {
      const plan = pending;
      const group = batch;
      clearTimeout(expiry);
      clearTimeout(batchExpiry);
      pending = batch = undefined;
      if (group && group.token === token) {
        const inspected = inspect(group.scope);
        if (group.code !== inspected.code) throw new Error();
        return applyConnection(inspected.plans);
      }
      if (!plan || plan.token !== token) throw new Error();
      const { product, kind, remove, code } = plan;
      return integration(product, kind === "hooks" ? "hooks" : "mcp", settingsFile(product, kind), db, remove, helper).apply(code);
    },
  };
}

export type Preview = ReturnType<ReturnType<typeof agentSettings>["preview"]>;
