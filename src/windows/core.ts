import { randomUUID } from "node:crypto";
import { once } from "node:events";
import { settings, RequestError } from "../board/settings.ts";
import { boardService } from "../board/service.ts";
import { MoveConflict } from "../board/relocation.ts";
import { lockWriter, openBoard } from "../git/database.ts";
import { databasePath } from "../git/storage.ts";
import { reader } from "../git/read.ts";
import { agentSettings } from "./integration.ts";
import { backups } from "./backups.ts";
import { windowsFile } from "./paths.ts";
import { resolveChat, resolveSession } from "./chats.ts";
import { outsideMonitor } from "./outside.ts";
import { sharingController } from "./enrollment.ts";
import { envelope, maxRequest, maxResponse, request, version, type Place, type Places } from "./protocol.ts";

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
      yield envelope.parse(JSON.parse(decoder.decode(pending)));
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

async function bounded<T>(job: Promise<T>) {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([job, new Promise<never>((_, reject) => { timer = setTimeout(reject, 6000); })]);
  } finally { clearTimeout(timer); }
}

async function run() {
  const stream = requests();
  const first = await stream.next();
  if (first.done || request.parse(first.value).op !== "hello") throw new Error();
  const file = windowsFile();
  const config = settings(file + ".json");
  const path = databasePath(file, config.repositories, false);
  using writer = lockWriter(path);
  using db = openBoard(path);
  const git = reader();
  const service = boardService(db, config, git, { root: file + ".hooks", trackMain: true });
  const copies = backups(path, config);
  const agents = agentSettings(file);
  const generation = randomUUID();
  let sequence = 0, revision = 0, started = false;
  const sharing = sharingController(file, db, service, git, () => changed(["sharing", "shared"]));
  const shared = sharing.reader;
  let deferred = false;
  function changed(ids?: string[]) {
    // 送信の初回照合が Git の起動より先に終わっても、世代の通知を hello より先に出さない。
    if (!started) return;
    sequence++;
    if (process.stdout.writableNeedDrain) { deferred = true; return; }
    send({ change: { generation, sequence, ids: ids && ids.length <= 100 ? ids : [] } });
  }
  function checked(place: Place) {
    const detail = service.detail(place.id);
    const { snapshot } = detail.row;
    if (snapshot.generation !== place.registration || snapshot.head !== place.head) {
      throw new RequestError(409, "作業場所の世代か先端が変わりました。");
    }
    return detail;
  }
  let last = first.value.id;
  let available = await git(process.cwd(), ["--version"]).then(() => true, () => false);
  let timer: NodeJS.Timeout | undefined;
  try {
    service.watch();
    const outside = outsideMonitor(file + ".hooks", () => changed(["outside"]));
    const common = db.prepare("SELECT common_dir FROM repositories WHERE id=?");
    const latest = db.prepare("SELECT ordinal FROM bindings WHERE source=? AND session_key=? ORDER BY id DESC LIMIT 1");
    const pollOutside = () => outside.tick(() => {
      const known = new Set<string>();
      for (const project of service.list(false).projects) {
        if (!project.monitoring) continue;
        known.add(project.path);
        const path = common.get(project.id)?.common_dir;
        if (typeof path === "string") known.add(path);
      }
      return known;
    }, n => Number(latest.get(n.source, n.session)?.ordinal) >= n.ordinal);
    send({ id: last, result: { generation } });
    agents.relocateOnStartup();
    started = true;
    void pollOutside();
    timer = setInterval(pollOutside, 1000);
    service.changes.on("change", changed);
    service.changes.on("change", sharing.change);
    process.stdout.on("drain", () => {
      // 大きな一覧の送信だけで再取得の通知を発生させない。
      if (deferred) { deferred = false; changed(); }
    });
    void service.rescan({}).catch(() => {});
    for await (const frame of stream) {
      const { id } = frame;
      if (id <= last || frame.op === "hello") throw new Error();
      last = id;
      let ok: boolean;
      const parsed = request.safeParse(frame);
      if (!parsed.success) {
        if (!send({ id, error: "invalid" })) await once(process.stdout, "drain");
        continue;
      }
      const { op, args } = parsed.data;
      if (op === "shutdown") {
        send({ id, result: null });
        break;
      }
      try {
        if (("generation" in args && args.generation !== generation) ||
            ("revision" in args && args.revision !== revision)) {
          throw new RequestError(409, "古い設定です。");
        }
        let result: unknown = null;
        switch (op) {
          case "manage_sharing":
            result = await sharing.command(args.operation);
            break;
          case "change_reader":
            await shared.change(args.action);
            break;
          case "read_shared":
            result = shared.read(args.offset, args.expected);
            break;
          case "read_shared_detail":
            result = await bounded(shared.readDetail(args.slot, args.version, args.placeId));
            break;
          case "read_timeline":
            result = await bounded(shared.readTimeline(args.slot, args.version, args.placeId, args.cursor));
            break;
          case "read_notices":
            result = await bounded(shared.readNotices(args.slot, args.version, args.cursor));
            break;
          case "read_graph":
            result = await bounded(shared.graph(args.query));
            break;
          case "list_places": {
            const sharingState = sharing.status();
            result = { ...service.list(args.history ?? false), generation, sequence, revision, git: available,
              node: process.versions.node, sqlite: process.versions.sqlite ?? "不明", sharing: sharingState.state,
              device: sharing.device(), agentUpdate: agents.startupNotice, outside: outside.list(),
              outsideFailed: outside.failed } satisfies Places;
            break;
          }
          case "rescan":
            available = await git(process.cwd(), ["--version"]).then(() => true, () => false);
            void service.rescan({}).catch(() => {});
            break;
          case "add_project":
            await service.configure(null, args.project, false);
            revision++;
            void pollOutside();
            break;
          case "edit_project":
            if ("worktreeId" in args.patch) {
              if (args.place?.id !== args.patch.worktreeId || checked(args.place).row.snapshot.presence !== "registered") {
                throw new RequestError(409, "作業場所を確認してください。");
              }
            } else if (args.place) throw new RequestError(400, "設定対象が異なります。");
            await service.configure(args.project, args.patch, false);
            revision++;
            break;
          case "preview_integration":
            result = "connect" in args ? agents.connect(args.connect) : agents.preview(args.product, args.kind, args.backup);
            break;
          case "apply_integration":
            result = agents.apply(args.token);
            break;
          case "auto_relocate":
            agents.setAutomatic(args.enabled);
            break;
          case "open_integration":
            result = agents.editorFile(args.product, args.kind);
            break;
          case "correct_report":
            await service.correct(args.taskId, args.report);
            break;
          case "change_link":
            await service.changeLink(args.taskId, args.decision);
            break;
          case "change_question":
            service.changeQuestion(args.worktreeId, { questionId: args.questionId, handled: args.handled });
            break;
          case "list_memos":
            result = service.memos.list(args.project, 100, args.offset);
            break;
          case "change_memo":
            result = service.memos.change(args.project, args.change, 100);
            break;
          case "archive_task": {
            const { row, undoArchive } = checked(args.place);
            if (row.snapshot.worktreeId !== args.decision.worktreeId ||
                (args.decision.action === "archive" ? row.archived || row.progress?.task?.taskId !== args.taskId
                  : args.decision.action !== "undoArchive" || undoArchive?.taskId !== args.taskId ||
                    undoArchive.key !== args.decision.historyKey)) {
              throw new RequestError(409, "保管する作業が変わりました。");
            }
            await service.changeLink(args.taskId, args.decision, args.place);
            break;
          }
          case "archive_place":
            checked(args.place);
            service.changeArchive(args.place.id, { action: args.action });
            break;
          case "set_retention":
            service.keep(args.retention);
            revision++;
            break;
          case "set_inactivity":
            service.setInactivity({ days: args.days });
            revision++;
            break;
          case "preview_erasure":
            result = service.removal(args.project);
            break;
          case "erase_records":
            service.removal(args.project, { confirmation: args.confirmation });
            revision++;
            break;
          case "list_backups":
            result = copies.list();
            break;
          case "create_backup":
            result = copies.create();
            break;
          case "restore_backup":
            result = copies.restore(args.backup);
            break;
          case "preview_cleanup": {
            const ids = args.places.map(place => checked(place).row.id);
            result = await service.cleanup("preview", { ids, mode: args.mode, historyKey: args.historyKey });
            break;
          }
          case "confirm_cleanup":
            result = await service.cleanup("start", args.approval);
            break;
          case "cleanup_status":
            result = service.cleanupStatus({ id: args.id });
            break;
          case "read_place":
            result = checked(args);
            break;
          case "open_chat":
            if ("outside" in args) {
              const entry = outside.session(args.outside);
              result = entry ? await bounded(resolveSession(db, entry.source, entry.session, entry.cwd,
                entry.kind === "session.ended" && entry.ordinal === 1, args.choice)) : null;
            } else result = await bounded(resolveChat(db, checked(args), args.target, args.choice));
            break;
          case "recheck_place":
            checked(args);
            result = await service.recheck(args.id);
            break;
          case "list_commits": {
            const { scope, page } = args;
            if ("id" in scope) checked(scope);
            const data = "project" in scope ? await service.commits(scope.project, page.offset)
              : await service.worktreeCommits(scope.id, page.offset);
            if ("version" in page && data.version !== page.version) throw new RequestError(409, "履歴が変わりました。");
            result = data;
            break;
          }
        }
        ok = send({ id, result }, id);
      } catch (e) {
        const error = e instanceof MoveConflict ? "different_repository" :
          e instanceof RequestError && e.status === 409 ? (op === "list_commits" ? "history_changed" : "conflict") :
          e instanceof RequestError && e.status === 404 ? "missing" :
          op === "open_integration" ? "editor" :
          op === "preview_integration" || op === "apply_integration" || op === "auto_relocate" ? "integration" :
          op.endsWith("_backup") || op === "list_backups" ? "backup" : "failed";
        ok = send({ id, error: op === "open_chat" && error === "failed" ? "chat" : error });
      }
      if (!ok) await once(process.stdout, "drain");
    }
  } finally {
    clearInterval(timer);
    sharing.close();
    service.changes.removeAllListeners();
    await service.close();
  }
}

// 例外・入力・設定の内容を出力しない。パイプ切断時は OS もロックを解放する。
process.stdout.on("error", () => process.exit(1));
run().catch(() => { process.exitCode = 1; process.stdin.destroy(); });
