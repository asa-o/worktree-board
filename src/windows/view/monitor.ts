import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { BoardRow, Detail, Memo } from "../../board/model.ts";
import type { MemoActions } from "../../ui/Memos.tsx";
import type { StorageActions } from "../../ui/Storage.tsx";
import type { ReadCommits } from "../../ui/GitHistory.tsx";
import type { ProgressActions } from "../../ui/Progress.tsx";
import type { ProjectActions } from "../../ui/Projects.tsx";
import type { Change, Places } from "../protocol.ts";
import { placeOf } from "./location.ts";

function message(error: unknown) {
  return typeof error === "string" ? error : "監視プロセスと通信できません。";
}

export async function command<T>(op: string, input: object): Promise<T> {
  try { return await invoke<T>(op, { input }); }
  catch (e) { throw new Error(message(e)); }
}

export function operations(board: Places | undefined, reload: () => void, row: BoardRow | undefined) {
  const generation = board?.generation;
  async function configure(op: "add_project" | "edit_project" | "set_retention" | "set_inactivity" | "erase_records", args: object) {
    if (!board) throw new Error("監視の復帰を待ってください。");
    try { await command(op, { generation, revision: board.revision, ...args }); }
    finally { reload(); }
  }
  const actions: ProjectActions = {
    pick: async () => {
      try { return { path: await invoke<string | null>("pick_folder") }; }
      catch (e) { throw new Error(message(e)); }
    },
    add: project => configure("add_project", { project }),
    edit: (project, patch) => configure("edit_project", { project: project.id, patch }),
    override: (row, target) => configure("edit_project", {
      project: row.projectId, patch: { worktreeId: row.id, target }, place: placeOf(row),
    }),
    recheck: row => command("recheck_place", { generation, ...placeOf(row) }),
  };
  const read: ReadCommits = (scope, offset, version) => command("list_commits", {
    generation, page: version ? { offset, version } : { offset },
    scope: typeof scope === "string" ? { project: scope }
      : { id: scope.worktreeId, head: scope.head, registration: scope.generation },
  });
  async function update(op: "correct_report" | "change_link" | "change_question" | "archive_task" | "archive_place", input: object) {
    try { await command(op, { generation, ...input }); }
    finally { reload(); }
  }
  const progress: ProgressActions = {
    archive: true,
    correct: (taskId, report) => update("correct_report", { taskId, report }),
    link: (taskId, decision) => "action" in decision && (decision.action === "archive" || decision.action === "undoArchive")
      ? update("archive_task", { taskId, decision, place: row && placeOf(row) })
      : update("change_link", { taskId, decision }),
    question: (worktreeId, change) => update("change_question", { worktreeId, ...change }),
  };
  const archive = (place: BoardRow, action: "archive" | "restore") =>
    update("archive_place", { place: placeOf(place), action });
  const storage: StorageActions = {
    retain: retention => configure("set_retention", { retention }),
    threshold: days => configure("set_inactivity", { days }),
    preview: project => command("preview_erasure", { generation, project }),
    erase: (project, confirmation) => configure("erase_records", { project, confirmation }),
  };
  return { actions, read, progress, archive, storage };
}

const openMemoLink = (href: string) => invoke<void>("open_memo_link", { href });

export function memoActions(generation: string): MemoActions {
  // 本文が長い場合も、保存後の一覧だけが通信上限を超えて失敗表示にならないようにする。
  async function load(project: string | null, signal?: AbortSignal, change?: object) {
    const result: Memo[] = [];
    for (;;) {
      signal?.throwIfAborted();
      const page = change && !result.length
        ? await command<Memo[]>("change_memo", { generation, project, change })
        : await command<Memo[]>("list_memos", { generation, project, offset: result.length });
      result.push(...page);
      if (page.length < 100) return result;
    }
  }
  return {
    list: load,
    change: (project, change) => load(project, undefined, change),
    open: openMemoLink,
  };
}

export function useMonitor(history: boolean, settings: () => void) {
  const [data, setData] = useState<{ board: Places; history: boolean }>();
  const [status, setStatus] = useState("starting");
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const [shared, updateShared] = useState(0);
  const refresh = useRef<() => void>(() => {});
  const openSettings = useEffectEvent(settings);

  useEffect(() => {
    let active = true, reading = false, queued = false, epoch = 0;
    let last: Places | undefined;
    // 通知が重なったら最後にもう一度照合する。欠番でも差分に依存しない。
    async function load() {
      if (reading) { queued = true; return; }
      reading = true;
      const at = epoch;
      try {
        const board = await command<Places>("list_places", { history });
        if (active && at === epoch) {
          last = board;
          setData({ board, history });
          setStatus("ready");
          if (!board.scanning) setRefreshing(false);
          setError("");
        }
      } catch (e) {
        if (active && at === epoch) {
          setError((e as Error).message);
          setStatus("stopped");
          setData(undefined);
          setRefreshing(false);
        }
      } finally {
        reading = false;
        if (active && queued) { queued = false; void load(); }
      }
    }
    refresh.current = load;
    const subscriptions = [
      listen<Change>("places-changed", ({ payload }) => {
        if (!payload.ids.length || payload.ids.includes("shared")) updateShared(n => n + 1);
        if (payload.ids.length === 1 && payload.ids[0] === "shared") return;
        if (!last || payload.generation !== last.generation || payload.sequence > last.sequence) void load();
      }),
      listen<string>("monitor", ({ payload }) => {
        epoch++;
        last = undefined;
        setData(undefined);
        setRefreshing(false);
        setError("");
        setStatus(payload);
        if (payload === "ready") void load();
      }),
      listen("settings", () => openSettings()),
    ];
    void Promise.all(subscriptions).then(() => { if (active) void load(); }).catch(e => {
      if (active) { setStatus("stopped"); setError(message(e)); }
    });
    const visible = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", visible);
      subscriptions.forEach(p => void p.then(off => off()).catch(() => {}));
    };
  }, [history]);

  async function rescan() {
    setError("");
    setRefreshing(true);
    try { await invoke("rescan"); refresh.current(); }
    catch (e) { setRefreshing(false); setError(message(e)); }
  }
  async function retry() {
    try { await invoke("retry_monitor"); refresh.current(); }
    catch (e) { setError(message(e)); }
  }
  return { board: data?.history === history ? data.board : undefined, status, error, refreshing, rescan, retry, shared,
    reload: () => refresh.current() };
}

export function usePlace(board: Places | undefined, row: BoardRow | undefined) {
  const [data, setData] = useState<{ generation: string; detail: Detail }>();
  const [error, setError] = useState("");
  useEffect(() => {
    setError("");
    if (!row || !board) { setData(undefined); return; }
    let active = true;
    const { generation } = board;
    command<Detail>("read_place", { generation, ...placeOf(row) }).then(detail => {
      if (active) setData({ generation, detail });
    }).catch(e => { if (active) setError(e.message); });
    return () => { active = false; };
  }, [board, row]);
  const detail = data && data.generation === board?.generation && data.detail.row.id === row?.id &&
    data.detail.row.snapshot.head === row.snapshot.head ? data.detail : undefined;
  return { detail, error };
}
