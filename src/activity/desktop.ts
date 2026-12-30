import { existsSync, lstatSync, readdirSync, realpathSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import type { Source } from "../contracts.ts";
import { databasePath, localPath } from "../git/storage.ts";
import { integration } from "./install.ts";

interface Homes { profile: string; codex?: string; claude?: string }
type Kind = "hooks" | "mcp";

function directory(value: string) {
  if (!localPath(value) || /[\x00-\x1f\u202a-\u202e\u2066-\u2069]/.test(value)) throw new Error();
  const path = resolve(value);
  if (!lstatSync(path).isDirectory() || realpathSync.native(path).toLowerCase() !== path.toLowerCase()) throw new Error();
  return path;
}

// トレイからは製品と連携の種類だけを指定する。プロジェクトの設定には触れない。
function target(homes: Homes, product: Source, kind: Kind, remove: boolean) {
  const profile = directory(homes.profile);
  if (product === "codex") {
    const root = directory(homes.codex ?? join(profile, ".codex"));
    return join(root, kind === "hooks" ? "hooks.json" : "config.toml");
  }
  const root = directory(homes.claude ?? join(profile, ".claude"));
  if (kind === "hooks") return join(root, "settings.json");
  // Claude が管理する既存のユーザーファイルに限定。独立の --mcp-config は別の設定元。
  const file = join(homes.claude === undefined ? profile : root, ".claude.json");
  if (!existsSync(file) || (!remove && existsSync(join(root, "worktree-board-mcp.json")))) throw new Error();
  return file;
}

function removal(product: Source, kind: Kind, file: string, db: string, bridge: string) {
  const prefix = basename(file) + ".wtb-";
  const names = readdirSync(dirname(file)).filter(name => name.startsWith(prefix) &&
    /^[a-f0-9]{32}-[a-f0-9-]{36}\.bak$/.test(name.slice(prefix.length)));
  const matches = new Map<string, ReturnType<typeof integration>>();
  for (const name of names) {
    try {
      const result = integration(product, kind, file, db, join(dirname(file), name), bridge);
      if (result.preview.code) matches.set(name.slice(prefix.length, prefix.length + 32), result);
    } catch { /* 別版・別の DB の控えや破損した控えは使わない。 */ }
  }
  if (matches.size !== 1) throw new Error();
  return [...matches.values()][0]!;
}

export function desktopPlan(homes: Homes, product: Source, kind: Kind, remove: boolean, db: string, bridge: string) {
  const file = target(homes, product, kind, remove);
  const inspect = () => {
    if (target(homes, product, kind, remove) !== file || !lstatSync(databasePath(db, [], true)).isFile() ||
        !lstatSync(bridge).isFile()) throw new Error();
    return remove ? removal(product, kind, file, db, bridge) : integration(product, kind, file, db, undefined, bridge);
  };
  const { preview } = inspect();
  const code = preview.code;
  if (!remove && preview.review.length) return {
    message: "旧版または別の設定があります。重複を避けるため変更しません。\n" + preview.review.join("、"),
  };
  if (!code) return { message: "追加する定義はありません。新しい会話で連携診断を確認してください。" };
  const mode = remove ? "解除" : "追加";
  const label = (product === "codex" ? "Codex" : "Claude Code") + (kind === "hooks" ? " のフック" : " の MCP");
  const message = [
    label + "を" + mode + "しますか？",
    file, "", mode + "する項目　" + preview.changed.join("、"),
    ...(preview.review.length ? ["変更済みのため保持　" + preview.review.join("、")] : []),
    JSON.stringify(preview.definition),
    ...(preview.disabled ? ["フックの無効化を維持します。"] : []),
    "", "対象製品を閉じてから続けてください。設定の隣に控えを作ります。",
    "控えに認証情報を含む場合があります。本人だけが読める場所で保管してください。",
  ].join("\n");
  return { message, apply() {
    const next = inspect();
    if (next.preview.code !== code) throw new Error();
    const backup = next.apply(code);
    const status = remove ? "解除しました。対象製品を開き直してください。" :
      "設定を追加しました。動作は確認待ちです。製品を開き直し、信頼設定と新しい会話での連携診断を確認してください。";
    return status + "\n控え　" + backup;
  } };
}
