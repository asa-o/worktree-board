import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { useEffect, useEffectEvent, useRef, useState } from "react";
import type { BoardRow, Detail } from "../../board/model.ts";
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

export function operations(board: Places | undefined, reload: () => void) {
  const generation = board?.generation;
  async function configure(op: "add_project" | "edit_project", args: object) {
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
  async function update(op: "correct_report" | "change_link" | "change_question", input: object) {
    try { await command(op, { generation, ...input }); }
    finally { reload(); }
  }
  const progress: ProgressActions = {
    archive: false,
    correct: (taskId, report) => update("correct_report", { taskId, report }),
    link: (taskId, decision) => update("change_link", { taskId, decision }),
    question: (worktreeId, change) => update("change_question", { worktreeId, ...change }),
  };
  return { actions, read, progress };
}

export function useMonitor(history: boolean, settings: () => void) {
  const [data, setData] = useState<{ board: Places; history: boolean }>();
  const [status, setStatus] = useState("starting");
  const [error, setError] = useState("");
  const [refreshing, setRefreshing] = useState(false);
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
  return { board: data?.history === history ? data.board : undefined, status, error, refreshing, rescan, retry,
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
