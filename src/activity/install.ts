import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, extname, join, resolve } from "node:path";
import { isDeepStrictEqual } from "node:util";
import { jsonSettings as json, editSetting as edit } from "./settings-json.ts";
import { parse as parseToml } from "smol-toml";
import type { Source } from "../contracts.ts";
import { databasePath, localPath } from "../git/storage.ts";
import { additions, handler, progressServer } from "./setup.ts";
import { legacySettings } from "./legacy.ts";
import { changedSetting, replaceSetting } from "./replace.ts";

function hash(...parts: unknown[]) {
  return createHash("sha256").update(JSON.stringify(parts)).digest("hex").slice(0, 32);
}

function hookPatch(product: Source, root: string, text: string, original?: string, helper?: string) {
  const current = json(text);
  const before = original === undefined ? current : json(original);
  const diff = additions(product, root, before, helper);
  const now = additions(product, root, current, helper);
  const changed: string[] = [];
  const review = original === undefined ? [...diff.review] : [];
  for (const [event, groups] of Object.entries(diff.append)) {
    const path = ["hooks", event];
    const entries: unknown[] | undefined = current.hooks?.[event];
    if (original === undefined) {
      text = entries ? edit(text, [...path, -1], groups[0]) : edit(text, path, groups);
    } else {
      const matches = entries?.filter(e => isDeepStrictEqual(e, groups[0])) ?? [];
      if (matches.length !== 1) {
        review.push(event);
        continue;
      }
      text = entries!.length === 1 && !before.hooks?.[event] ? edit(text, path, undefined) :
        edit(text, [...path, entries!.indexOf(matches[0])], undefined);
    }
    changed.push(event);
  }
  const result = json(text);
  if (changed.length && original !== undefined && !before.hooks && !Object.keys(result.hooks).length) {
    text = edit(text, ["hooks"], undefined);
  }
  additions(product, root, json(text), helper);
  return { text, changed, review, disabled: now.disabled, definition: { hooks: [handler(product, root, helper)] } };
}

function serverPatch(product: Source, db: string, text: string, original?: string, helper?: string) {
  const server = progressServer(product, db, helper);
  const claude = product === "claude";
  const key = claude ? "mcpServers" : "mcp_servers";
  const definition = claude ? { type: "stdio", ...server } : server;
  const parse = claude ? json : parseToml;
  const current = parse(text);
  const servers = current[key];
  if (servers !== undefined && (!servers || typeof servers !== "object" || Array.isArray(servers))) throw new Error();
  const name = key + ".board";
  const skip = { text, changed: [] as string[], review: [name], disabled: false, definition };
  const body = "\n[mcp_servers.board]\ncommand = " + JSON.stringify(server.command) +
    "\nargs = " + JSON.stringify(server.args) + "\n";
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  const block = body.replaceAll("\n", eol);
  if (original === undefined) {
    const others = Object.entries(servers ?? {}).filter(([key]) => key !== "board");
    if (others.some(([, s]: [string, any]) =>
      Array.isArray(s?.args) && s.args.some((v: unknown) => typeof v === "string" &&
        /\/(?:progress\/cli\.ts|helper\.mjs)$/i.test(v.replaceAll("\\", "/"))))) return skip;
    if (servers?.board !== undefined) {
      return helper && isDeepStrictEqual({ ...servers.board }, definition) ? { ...skip, review: [] } : skip;
    }
    text = claude ? edit(text, [key, "board"], definition) : text + block;
    if (!isDeepStrictEqual({ ...parse(text)[key]?.board }, definition)) throw new Error();
  } else {
    const before = parse(original);
    if (before[key]?.board !== undefined || !isDeepStrictEqual({ ...servers?.board }, definition)) return skip;
    if (claude) {
      const whole = !before[key] && Object.keys(servers).length === 1;
      text = edit(text, whole ? [key] : [key, "board"], undefined);
    } else {
      if (text.split(block).length !== 2) return skip;
      const next = text.replace(block, "");
      delete servers.board;
      if (!before[key] && !Object.keys(servers).length) delete current[key];
      if (!isDeepStrictEqual(parse(next), current)) return skip;
      text = next;
    }
    if (parse(text)[key]?.board !== undefined) throw new Error();
  }
  return { text, changed: [name], review: [], disabled: false, definition };
}

// 既存の本文は表示しない。控えは明示的な適用時だけ設定の隣に作る。
export function integration(product: Source, kind: "hooks" | "mcp", file: string, db: string, remove?: string,
  helper?: string, connect = false) {
  const toml = product === "codex" && kind === "mcp";
  if (!localPath(file) || extname(file).toLowerCase() !== (toml ? ".toml" : ".json") ||
      db === ":memory:" || resolve(file) === resolve(db)) throw new Error();
  databasePath(db, [], true);
  const read = (path: string) => {
    databasePath(path, [], true);
    return existsSync(path) ? new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(readFileSync(path)) : null;
  };
  const prior = read(file);
  const blank = toml ? "" : "{}\n";
  const strip = (s: string) => s.replace(/^\uFEFF/, "");
  const patcher = kind === "hooks" ? hookPatch : serverPatch;
  const target = kind === "hooks" ? db + ".hooks" : db;
  const initial = prior ?? blank;
  const change = (text: string, original?: string) => patcher(product, target, text, original, helper);
  const signature = (base: string) => hash(product, kind, file, db, base, change(strip(base)).definition);
  let original: string | undefined;
  if (remove) {
    if (prior === null || !remove.startsWith(file + ".wtb-") || dirname(remove) !== dirname(file) ||
        !/^[a-f0-9]{32}-[a-f0-9-]{36}\.bak$/.test(remove.slice(file.length + 5))) throw new Error();
    const saved = read(remove);
    if (saved === null || !remove.startsWith(file + ".wtb-" + signature(saved) + "-")) throw new Error();
    // 一括切替後の解除では、旧版のコマンドを再び有効にしない。
    original = helper ? legacySettings(product, kind, strip(saved), helper, target, true).text : strip(saved);
  }
  const base = strip(initial);
  const { text: clean, moved } = connect && helper ? legacySettings(product, kind, base, helper, target) :
    { text: base, moved: [] };
  const patch = change(clean, original);
  const relocationOnly = moved.length > 0 && !patch.changed.length;
  patch.changed.unshift(...moved);
  const unchanged = original !== undefined && change(original).text === strip(initial);
  const next = (initial.startsWith("\uFEFF") ? "\uFEFF" : "") + (unchanged ? original : patch.text);
  const code = hash(file, prior, next, remove);
  const options = { flag: "wx", flush: true, mode: 0o600 };
  function replace(expected: string | null, value: string) {
    const temp = join(dirname(file), ".wtb-" + randomUUID() + ".tmp");
    writeFileSync(temp, value, options);
    try {
      if (read(file) !== expected || read(temp) !== value) throw changedSetting();
      try { replaceSetting(temp, file, expected, value); }
      catch (error) {
        // 応答を失った場合でも、置き換え済みなら一括復元の対象に含める。
        if (existsSync(temp) || read(file) !== value) throw error;
      }
    } finally {
      if (existsSync(temp)) unlinkSync(temp);
    }
  }
  return {
    fingerprint: code, switching: clean !== base, relocated: moved.length > 0, relocationOnly,
    current: () => read(file) === prior,
    installed: () => read(file) === next,
    preview: { file, remove: !!remove, changed: patch.changed, review: patch.review, disabled: patch.disabled,
      definition: patch.definition, code: patch.changed.length ? code : null },
    apply(confirm: string, onBackup?: (name: string) => void) {
      if (!patch.changed.length || confirm !== code || read(file) !== prior) throw changedSetting();
      const backup = file + ".wtb-" + (remove ? "undo" : signature(initial)) + "-" + randomUUID() + ".bak";
      if (connect) mkdirSync(dirname(file), { recursive: true });
      writeFileSync(backup, initial, options);
      if (read(backup) !== initial) throw new Error();
      onBackup?.(basename(backup));
      replace(prior, next);
      return basename(backup);
    },
    rollback() {
      if (prior === null) {
        if (read(file) !== next) throw new Error();
        unlinkSync(file);
      } else replace(next, prior);
    },
  };
}
