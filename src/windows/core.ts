import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { settings, RequestError } from "../board/settings.ts";
import { boardService } from "../board/service.ts";
import { lockWriter, openBoard } from "../git/database.ts";
import { databasePath } from "../git/storage.ts";
import { reader } from "../git/read.ts";
import { windowsFile } from "./paths.ts";
import { maxRequest, maxResponse, places, request, version } from "./protocol.ts";

async function* requests() {
  const decoder = new TextDecoder("utf-8", { fatal: true });
  let pending = Buffer.alloc(0);
  for await (const chunk of process.stdin) {
    let start = 0;
    for (;;) {
      const end = chunk.indexOf(10, start);
      const part = chunk.subarray(start, end === -1 ? undefined : end);
      if (pending.length + part.length > maxRequest) throw new Error();
      pending = Buffer.concat([pending, part]);
      if (end === -1) break;
      yield request.parse(JSON.parse(decoder.decode(pending)));
      pending = Buffer.alloc(0);
      start = end + 1;
    }
  }
  if (pending.length) throw new Error();
}

function send(message: object, id?: number) {
  let line = JSON.stringify({ version, ...message });
  if (Buffer.byteLength(line) > maxResponse) {
    if (!id) throw new Error();
    line = JSON.stringify({ version, id, error: "too_large" });
  }
  return process.stdout.write(line + "\n");
}

async function run() {
  const stream = requests();
  const first = await stream.next();
  if (first.done || first.value.op !== "hello") throw new Error();
  const file = windowsFile();
  const config = settings(file + ".json");
  const path = databasePath(file, config.repositories, false);
  using writer = lockWriter(path);
  using db = openBoard(path);
  const git = reader();
  const service = boardService(db, config, git, { root: file + ".hooks" });
  const generation = randomUUID();
  let sequence = 0;
  let last = first.value.id;
  let available = await git(process.cwd(), ["--version"]).then(() => true, () => false);
  try {
    service.watch();
    send({ id: last, result: { generation } });
    let deferred = false;
    function changed(ids?: string[]) {
      sequence++;
      if (process.stdout.writableNeedDrain) { deferred = true; return; }
      send({ change: { generation, sequence, ids: ids && ids.length <= 100 ? ids : [] } });
    }
    service.changes.on("change", changed);
    process.stdout.on("drain", () => {
      // 大きな一覧の送信だけで再取得の通知を発生させない。
      if (deferred) { deferred = false; changed(); }
    });
    void service.rescan({}).catch(() => {});
    for await (const { op, args, id } of stream) {
      if (id <= last || op === "hello") throw new Error();
      last = id;
      if (op === "shutdown") {
        send({ id, result: null });
        break;
      }
      let ok: boolean;
      try {
        if (op === "rescan") {
          available = await git(process.cwd(), ["--version"]).then(() => true, () => false);
          void service.rescan({}).catch(() => {});
        }
        if (op === "add_project") await service.configure(null, args);
        const result = op === "list_places" ? places(service.list(false), generation, sequence, available) : null;
        ok = send({ id, result }, id);
      } catch (e) {
        ok = send({ id, error: e instanceof RequestError && e.status === 409 ? "conflict" : "failed" });
      }
      if (!ok) await once(process.stdout, "drain");
    }
  } finally {
    service.changes.removeAllListeners();
    await service.close();
  }
}

// 例外・入力・設定の内容を出力しない。パイプ切断時は OS もロックを解放する。
process.stdout.on("error", () => process.exit(1));
run().catch(() => { process.exitCode = 1; process.stdin.destroy(); });
