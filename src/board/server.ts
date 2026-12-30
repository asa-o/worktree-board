import { browserAccess, type Tray } from "./browser-access.ts";
import { protocol } from "../cloud-contract/browser.ts";
import { shortcutOptions, type Launcher } from "./startup.ts";
import { randomBytes } from "node:crypto";
import { readFileSync, readdirSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";
import { z } from "zod";
import type { BoardService } from "./service.ts";
import { RequestError } from "./settings.ts";

export function assets(root = join(import.meta.dirname, "../../dist")) {
  const files = new Map([["/", { type: "text/html", body: readFileSync(join(root, "index.html")) }]]);
  for (const name of readdirSync(join(root, "assets"))) {
    if (!/^[\w.-]+\.(js|css)$/.test(name)) continue;
    files.set("/assets/" + name, {
      type: name.endsWith(".js") ? "text/javascript" : "text/css", body: readFileSync(join(root, "assets", name)),
    });
  }
  return files;
}

async function body(request: IncomingMessage, response?: ServerResponse) {
  if (!/^application\/json(?:;\s*charset=utf-8)?$/i.test(request.headers["content-type"] ?? "")) {
    throw new RequestError(415, "JSON を指定してください。");
  }
  const chunks: Buffer[] = [];
  let bytes = 0;
  for await (const chunk of request) {
    bytes += chunk.length;
    if (bytes > 16384) throw new RequestError(413, "入力が長すぎます。");
    chunks.push(chunk);
  }
  if (response?.destroyed) throw new RequestError(401, "接続を確認してください。");
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } catch {
    throw new RequestError(400, "JSON を確認してください。");
  }
}

function stream(service: BoardService, res: ServerResponse) {
  res.setHeader("Content-Type", "text/event-stream");
  res.writeHead(200, { "Connection": "keep-alive" });
  const notify = (changed?: string[]) => {
    const status = { ...service.diagnostics(), changed };
    res.write("id: " + status.sequence + "\ndata: " + JSON.stringify(status) + "\n\n");
  };
  // 初回・再接続と全体走査では changed を省略し、一覧の再取得を促す。
  service.changes.on("change", notify);
  const ping = setInterval(() => res.write(": ping\n\n"), 15000);
  res.on("close", () => {
    clearInterval(ping);
    service.changes.off("change", notify);
  });
  notify();
}

async function route(service: BoardService, request: IncomingMessage, response: ServerResponse, sharing?: import("../cloud/local.ts").LocalApi) {
  const { method, url } = request;
  if (url === "/api/live" && method === "GET") return sharing?.live?.() ?? null;
  if (url === "/api/connect" && method === "POST" && sharing?.connect) return sharing.connect(await body(request, response));
  if (url === "/api/sharing" && (method === "GET" || method === "POST")) {
    return sharing ? sharing(method === "POST" ? await body(request, response) : undefined) :
      { enabled: false, bindings: [], message: "デバッグ起動では共有は無効です。接続先を設定し、永続 DB で npm run board を起動してください。" };
  }
  const memos = /^\/api\/memos(?:\/([\w-]+))?$/.exec(url!);
  if (memos && method === "GET") return service.memos.list(memos[1] ?? null);
  if (memos && method === "POST") return service.memos.change(memos[1] ?? null, await body(request, response));
  if (method === "GET") {
    if (url === "/api/overview" || url === "/api/history") return service.list(url === "/api/history");
    if (url === "/api/diagnostics") return service.diagnostics();
    if (url === "/api/events") return stream(service, response);
    const graph = /^\/api\/(repositories|worktrees)\/([\w-]+)\/commits(?:\?offset=(\d{1,9}))?$/.exec(url!);
    if (graph) {
      const [, scope, id, offset] = graph;
      return scope === "worktrees" ? service.worktreeCommits(id!, Number(offset ?? 0)) : service.commits(id!, Number(offset ?? 0));
    }
    const remove = /^\/api\/repositories\/([\w-]+)\/erasure$/.exec(url!);
    if (remove) return service.removal(remove[1]!);
    const match = /^\/api\/worktrees\/([\w-]+)$/.exec(url!);
    if (match) return service.detail(match[1]!);
  }
  if (method === "POST" || method === "PATCH") {
    const input = await body(request, response);
    const edit = /^\/api\/repositories\/([\w-]+)$/.exec(url!);
    const remove = /^\/api\/repositories\/([\w-]+)\/erasure$/.exec(url!);
    const check = /^\/api\/worktrees\/([\w-]+)\/recheck$/.exec(url!);
    const archive = /^\/api\/worktrees\/([\w-]+)\/archive$/.exec(url!);
    const question = /^\/api\/worktrees\/([\w-]+)\/question$/.exec(url!);
    const task = /^\/api\/tasks\/([\w-]+)\/(reports|links)$/.exec(url!);
    if (method === "POST" && (url === "/api/folder" || url === "/api/cleanup/preview")) {
      const controller = new AbortController();
      const cancel = () => controller.abort();
      response.once("close", cancel);
      try {
        if (url === "/api/cleanup/preview") return await service.cleanup("preview", input, controller.signal);
        z.strictObject({}).parse(input);
        return await service.pickFolder(controller.signal);
      } finally { response.off("close", cancel); }
    }
    if (method === "POST" && url === "/api/cleanup/remove") return service.cleanup("remove", input);
    if (method === "POST" && url === "/api/rescan") await service.rescan(input);
    else if (method === "POST" && url === "/api/retention") service.keep(input);
    else if (method === "POST" && url === "/api/inactivity") service.setInactivity(input);
    else if (method === "POST" && question) service.changeQuestion(question[1]!, input);
    else if (method === "POST" && archive) service.changeArchive(archive[1]!, input);
    else if (method === "POST" && remove) service.removal(remove[1]!, input);
    else if (method === "POST" && task && task[2] === "reports") return service.correct(task[1]!, input);
    else if (method === "POST" && task) await service.changeLink(task[1]!, input);
    else if (method === "POST" && url === "/api/repositories") await service.configure(null, input);
    else if (method === "PATCH" && edit) await service.configure(edit[1]!, input);
    else if (method === "POST" && check) {
      z.strictObject({}).parse(input);
      return service.recheck(check[1]!);
    } else throw new RequestError(404, "操作が見つかりません。");
    return service.diagnostics();
  }
  throw new RequestError(404, "操作が見つかりません。");
}

export async function serve(service: BoardService, port: number, files = assets(), sharing?: import("../cloud/local.ts").LocalApi,
  hosting?: string, launcher?: Launcher, tray?: Tray, testing = false) {
  let access: ReturnType<typeof browserAccess> | undefined;
  let writes = 0;
  const token = randomBytes(32).toString("base64url");
  const invitation = randomBytes(32).toString("base64url");
  const server = createServer(async (request, response) => {
    const { headers, method, url } = request;
    response.setHeader("Cache-Control", "no-store");
    // Firefox は no-referrer だと、この PC 内の POST でも Origin を null にする。
    // 外部への参照元送信を止めたまま、接続と更新の送信元を照合する。
    response.setHeader("Referrer-Policy", "same-origin");
    response.setHeader("X-Content-Type-Options", "nosniff");
    response.setHeader("Cross-Origin-Resource-Policy", "same-origin");
    const frame = hosting && url === "/pc" && method === "GET";
    response.setHeader("Content-Security-Policy", "default-src 'self'; object-src 'none'; frame-ancestors " +
      (frame ? hosting : "'none'") + "; base-uri 'none'; form-action 'none'");
    const json = (status: number, value: unknown) => {
      response.writeHead(status, { "Content-Type": "application/json; charset=utf-8" });
      response.end(JSON.stringify(value));
    };
    try {
      const origin = new URL("http://127.0.0.1:" + request.socket.localPort).origin;
      if (headers.host !== origin.slice(7) || (headers.origin !== undefined && headers.origin !== origin) ||
          (method !== "GET" && headers.origin !== origin)) {
        throw new RequestError(403, "許可されていない接続です。");
      }
      if (testing && (url !== "/pc/info" || headers.authorization !== "Bearer " + token)) return json(503, {});
      if (hosting && launcher && url === "/pc/open" && method === "POST") {
        if (headers.authorization !== "Bearer " + launcher.proof) throw new RequestError(401, "呼び出し資格を確認してください。");
        launcher.open();
        response.writeHead(204);
        return response.end();
      }
      // 親には API の鍵を渡さない。埋め込み先の同一オリジンからだけ起動情報を交換できる。
      const bearer = /^Bearer ([\w-]{43})$/.exec(headers.authorization ?? "")?.[1];
      if (access && method === "POST" && headers["sec-fetch-site"] === "same-origin") {
        if (url === "/pc/info") return json(200, { hosting, version: protocol });
        if (url === "/pc/close" && bearer) {
          access.close(bearer);
          return json(200, {});
        }
        if (url === "/pc/start" || url === "/pc/finish") {
          const controller = new AbortController();
          response.once("close", () => controller.abort());
          const reply = await access.exchange(url === "/pc/start" ? "start" : "finish",
            await body(request, response), bearer, controller.signal);
          if (!response.destroyed) return json(200, reply);
          return;
        }
      }
      if (!tray && hosting && url === "/pc/connect" && method === "POST" && headers["sec-fetch-site"] === "same-origin") {
        // 起動し直すと以前の URL は使えない。接続先にだけ失効を通知できるようにする。
        if (headers.authorization !== "Bearer " + invitation) return json(401, { hosting });
        return json(200, { token, hosting });
      }
      const asset = files.get(frame ? "/" : url!);
      if (asset && method === "GET") {
        response.writeHead(200, { "Content-Type": asset.type + "; charset=utf-8" });
        return response.end(asset.body);
      }
      if (!url?.startsWith("/api/")) throw new RequestError(404, "ページが見つかりません。");
      if (!bearer || (access ? !access.admit(bearer, response) : bearer !== token)) throw new RequestError(401, "起動時の URL を開き直してください。");
      if (access && url === "/api/update" && method === "POST") {
        const { id, ready } = z.strictObject({ id: z.string().length(43), ready: z.boolean() }).parse(await body(request, response));
        return json(access.reply(bearer, id, ready) ? 200 : 409, {});
      }
      if (access?.switching() && (method !== "GET" || url === "/api/live")) {
        throw new RequestError(503, "Windows 版を更新中です。");
      }
      if (url === "/api/shortcuts" && method === "POST" && hosting && launcher && sharing?.().automatic) {
        const options = shortcutOptions.parse(await body(request, response));
        try { launcher.shortcuts(options); }
        catch { throw new RequestError(409, "接続済みです。ショートカットを作成できません。既存のリンクと保存先を確認してください。"); }
        return json(200, { ok: true });
      }
      const writing = method !== "GET";
      if (writing) writes++;
      try {
        const result = await route(service, request, response, sharing);
        if (!response.headersSent) json(200, result);
      } finally { if (writing) writes--; }
    } catch (error) {
      if (response.destroyed) return;
      if (response.headersSent) return response.end();
      if (error instanceof RequestError) json(error.status, { error: error.message });
      else if (error instanceof z.ZodError && url?.startsWith("/api/cleanup/")) {
        json(400, { error: "削除対象と確認内容を見直してください。一度に選べるのは100件までです。" });
      }
      else if (error instanceof z.ZodError && url?.startsWith("/api/memos")) {
        json(400, { error: "メモの内容（4,000文字以内）と保存先を確認してください。認証情報は保存できません。" });
      }
      else if (error instanceof z.ZodError) json(400, { error: url?.startsWith("/api/tasks/") ?
        "作業ID、機能名（80文字以内）、各項目（400文字以内）と秘密情報の有無を確認してください。" :
        "入力を確認してください。比較先にはローカルブランチ名を指定します。" });
      else json(500, { error: "処理に失敗しました。設定と保存先を確認してください。" });
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(port || tray?.store.port || 0, "127.0.0.1", () => resolve());
  });
  const address = server.address();
  if (!address || typeof address === "string") throw new Error();
  const origin = new URL("http://127.0.0.1:" + address.port).origin;
  if (tray) {
    try {
      if (!hosting) throw new Error();
      access = browserAccess(tray, hosting, address.port);
    } catch (error) {
      server.close();
      server.closeAllConnections();
      throw error;
    }
  }
  const launch = tray ? hosting + "/" : hosting ? hosting + "/#pc=" + address.port + "." + invitation : origin + "/#" + token;
  return {
    activate(api?: import("../cloud/local.ts").LocalApi) { sharing = api; testing = false; },
    origin, token, launch, access, updatingBlocked: () => writes > 0,
    async close() {
      access?.stop();
      const stopped = new Promise<void>(resolve => server.close(() => resolve()));
      server.closeAllConnections();
      await stopped;
      await service.close();
    },
  };
}
