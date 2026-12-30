import { checkpoint, validateCheckpoint } from "./update.ts";
import { permissionStore } from "./permissions.ts";
import type { Tray } from "./browser-access.ts";
import { createInterface } from "node:readline";
import { parseArgs } from "node:util";
import { z } from "zod";
import { boardOrigin } from "../cloud-contract/environment.ts";
import { configuredTarget } from "../cloud/credentials.ts";
import { WriterBusy } from "../git/database.ts";
import { GitNotFound, pinGit } from "../git/read.ts";
import { boardFile } from "../git/storage.ts";
import { runBoard } from "./runtime.ts";
import { applyTarget, openBrowser } from "./startup.ts";

// 親との専用パイプには状態だけを流す。URL や API の鍵を親に渡さない。
function signal(code: "ready" | "local" | "stopped" | "git-missing" | "git-unsupported" |
  "port-busy" | "db-busy" | "startup-failed" | "scan-failed" | "permission-error" | "target-conflict") {
  process.stdout.write(code + "\n");
}

function tray(path: string, site: string): Tray {
  return {
    store: permissionStore(path, site),
    connected: () => process.stdout.write("connected\n"),
    prompt: (id, code, once) => process.stdout.write(["confirm", id, code, once ? "once" : "pair"].join(" ") + "\n"),
    list: (port, ids) => process.stdout.write(["permits", port, ...ids].join(" ") + "\n"),
  };
}

export async function resident(dist: string, bundled?: unknown, update?: { check?: string }) {
  if (process.stdin.isTTY || process.stdout.isTTY) throw new Error("常駐アプリから起動してください。");
  const commands = createInterface({ input: process.stdin });
  let closed = false;
  let stop!: () => void;
  const stopped = new Promise<void>(resolve => {
    stop = resolve;
    commands.once("close", () => { closed = true; resolve(); });
  });
  try {
    const { values } = parseArgs({ options: {
      local: { type: "boolean" }, db: { type: "string" }, config: { type: "string" }, port: { type: "string" },
    } });
    const port = z.coerce.number().int().min(0).max(65535).parse(values.port ?? 47831);
    const file = boardFile(values.db);
    try {
      await pinGit();
    } catch (error) {
      signal(error instanceof GitNotFound ? "git-missing" : "git-unsupported");
      return;
    }
    if (closed) return;
    let hosting: string | undefined;
    if (!values.local && file !== ":memory:") {
      if (bundled !== undefined) {
        try { applyTarget(bundled); }
        catch { signal("target-conflict"); return; }
      }
      const target = configuredTarget();
      if (target?.boardDomain) hosting = boardOrigin(target.boardDomain);
    }
    const local = process.env.LOCALAPPDATA!;
    const check = update?.check;
    const trial = check ? {
      validate() { validateCheckpoint(local, bundled, file, check); },
      async activate(origin: string, token: string) {
        const response = await fetch(origin + "/pc/info", { method: "POST", redirect: "error",
          headers: { origin, "sec-fetch-site": "same-origin", authorization: "Bearer " + token }, signal: AbortSignal.timeout(4000) });
        if (!response.ok || (await response.json()).hosting !== hosting) throw new Error();
        const approved = new Promise<boolean>(resolve => commands.once("line", text => resolve(text === "activate")));
        process.stdout.write("healthy\n");
        if (!await Promise.race([approved, stopped])) throw new Error();
      },
    } : undefined;
    await runBoard({ file, port, config: values.config, hosting, dist, tray, trial }, async ({ service, server, sending }) => {
      if (closed) return;
      let preparing = false;
      async function prepare() {
        const access = server.access;
        if (!access || preparing) return;
        preparing = true;
        try {
          if (!await access.prepare() || !access.switching() || closed || server.updatingBlocked() || service.busy() || sending()) return;
          // 最終確認から控え、停止開始まで同一イベントループ内。新たな送信・変更を差し込まない。
          const id = checkpoint(local, bundled, file);
          access.restart();
          process.stdout.write("checkpoint " + id + "\n");
          closed = true;
          stop();
        } catch { /* 失敗時には現行版の受付に戻る。 */ }
        finally {
          if (!closed) {
            access.release();
            process.stdout.write("deferred\n");
            preparing = false;
          }
        }
      }
      commands.on("line", line => {
        if (closed) return;
        if (line === "prepare" && update) { void prepare(); return; }
        if (line === "open" || (line === "setup" && !server.access)) openBrowser(server.launch);
        if (!server.access) return;
        if (line === "setup") {
          server.access.enable();
          openBrowser(server.launch + "#setup=" + (new URL(server.origin).port || "80"));
        }
        const command = /^(allow|deny|revoke) ([\w-]{43})$/.exec(line);
        if (!command) return;
        if (command[1] === "revoke") {
          try { server.access.revoke(command[2]!); } catch { signal("permission-error"); }
        } else server.access.decide(command[2]!, command[1] === "allow");
      });
      signal(hosting ? "ready" : "local");
      void service.rescan({}).catch(() => { if (!closed) signal("scan-failed"); });
      await stopped;
    });
    signal("stopped");
  } catch (error) {
    signal(error instanceof WriterBusy ? "db-busy" :
      (error as NodeJS.ErrnoException)?.code === "EADDRINUSE" ? "port-busy" : "startup-failed");
  } finally {
    commands.close();
    process.stdin.destroy();
  }
}
