import { invoke } from "@tauri-apps/api/core";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import { ArrowLeft, FolderSearch, Network, GitBranch, GitGraph, History, LayoutGrid, Menu, Monitor, Plus, Radio, RefreshCw, Settings2, X } from "lucide-react";
import { Brand, Labels, ListInfo, ProjectMark, wideScreen } from "../../board-view/List.tsx";
import { pick } from "../../board-view/model.ts";
import { reasons } from "../../git/labels.ts";
import { connection, Diagnostics } from "../../ui/Activity.tsx";
import { Inspector, InspectorHead } from "../../ui/Detail.tsx";
import { ChatActions } from "../../ui/Chat.tsx";
import { GitHistory, WorktreeGraph } from "../../ui/GitHistory.tsx";
import { Controls, Empty, Metrics, PlaceRows, Row } from "../../ui/PlaceList.tsx";
import { emptyRegistration, Modal, ProjectSettings, Registration } from "../../ui/Projects.tsx";
import { clock, initial, loadFilters, stamp } from "../../ui/view.ts";
import { useCleanup, type Selection } from "../../ui/Cleanup.tsx";
import { MemoButton, Memos } from "../../ui/Memos.tsx";
import { Storage } from "../../ui/Storage.tsx";
import { Backups } from "./Backups.tsx";
import { Shared, SharedInspector, SharedRow, useReader } from "./Shared.tsx";
import { deviceName } from "./sharedRows.ts";
import { localPC, worktrees } from "./worktrees.ts";
import { Sharing } from "./Sharing.tsx";
import { placeOf } from "./location.ts";
import type { ChatChoices, Place, Places } from "../protocol.ts";
import { ChatPicker, type Picker } from "./ChatPicker.tsx";
import { Integration } from "./Integration.tsx";
import { Outside, ongoing } from "./Outside.tsx";
import { command, memoActions, operations, useMonitor, usePlace } from "./monitor.ts";
import "../../ui/style.css";
import "./style.css";

function Startup({ board }: { board: Places }) {
  const [enabled, setEnabled] = useState<boolean>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  useEffect(() => { void invoke<boolean>("startup_status").then(setEnabled).catch(e => setError(String(e))); }, []);
  async function change(enabled: boolean) {
    setBusy(true);
    setError("");
    try { setEnabled(await invoke<boolean>("change_startup", { enabled })); }
    catch (e) { setError(String(e)); }
    finally { setBusy(false); }
  }
  return <section className="startup">
    <label><input type="checkbox" checked={enabled ?? false} disabled={enabled === undefined || busy}
      onChange={e => void change(e.target.checked)} />ログオン時にトレイで起動する</label>
    <p>画面を閉じても監視を続けます。停止するときはトレイから「終了」を選びます。</p>
    <p>共有状態　{board.sharing ?? "共有オフ"}。送信先と対象は「共有設定」で確認できます。</p>
    <h3>実行環境</h3>
    <p>Git {board.git ? "利用可能" : "起動不可"}　WebView2 起動済み</p>
    <p>Node.js {board.node}　SQLite {board.sqlite}</p>
    {error && <p role="alert">{error}</p>}
  </section>;
}

function App() {
  const [filters, setFilters] = useState(() => ({ ...loadFilters(), history: false, pc: "" }));
  const [graphId, graph] = useState<string | null>(null);
  const [selected, choose] = useState<string | null>();
  const [tree, showTree] = useState(false);
  const [chatError, warnChat] = useState("");
  const [picker, pickChat] = useState<Picker>();
  async function openChat(input: object) {
    const result = await command<ChatChoices | null>("open_chat", input);
    if (result) pickChat({ ...result, select: choice => command<void>("open_chat", { ...input, choice }) });
  }
  const [dialog, setDialog] = useState<"menu" | "add" | "settings" | "startup" | "sharing" | "diagnosis" | "agents" | null>(null);
  const [seenUpdate, setSeenUpdate] = useState("");
  const [memo, openMemo] = useState<{ scope: string; board: Places }>();
  const [dirty, setDirty] = useState(false);
  const [checked, check] = useState<string[]>([]);
  const [draft, setDraft] = useState(emptyRegistration);
  const [outside, showOutside] = useState(false);
  const [fromFolder, setFolder] = useState("");
  const [folderDrafts, setFolderDrafts] = useState(new Map<string, typeof emptyRegistration>());
  const wide = useSyncExternalStore(wideScreen.subscribe, wideScreen.matches);
  const previous = useRef(filters);
  const [sharedOnly, setSharedOnly] = useState(false);
  const { board, status, error, refreshing, rescan, retry, reload, shared } = useMonitor(filters.history,
    () => { setSharedOnly(false); if (!memo && !cleanup) setDialog(old => old && old !== "menu" ? old : "startup"); });
  const { dialog: cleanup, review, notice, running } = useCleanup<Selection & { generation: string; places: Place[] }>({
    preview: ({ generation, mode, historyKey, places }) => command("preview_cleanup", { generation, mode, historyKey, places }),
    confirm: ({ generation }, approval) => command("confirm_cleanup", { generation, approval }),
    status: ({ generation }, id) => command("cleanup_status", { generation, id }),
  }, () => { check([]); if (!wide) choose(null); }, result => {
    if (result?.results.some(r => r.removed && (r.id === selected || r.id === detail?.row.snapshot.worktreeId))) choose(undefined);
    reload();
  });
  const obscured = !!(dialog || memo || cleanup || picker);
  const [registering, setRegistering] = useState(false);
  const unsaved = dirty || folderDrafts.size > 0 || (dialog === "add" ? registering : Object.values(draft).some(Boolean));
  useLayoutEffect(() => { void invoke("set_unsaved", { dirty: unsaved }); }, [unsaved]);
  const inGraph = graphId !== null;
  const combined = !!board?.device && !filters.history && !inGraph;
  const reader = useReader(board?.generation ?? "", !!board && (sharedOnly || combined), shared);
  const stateOfReader = reader.board?.state;
  const reading = stateOfReader === "受信中" || stateOfReader === "切断";
  const view = board && worktrees(board, filters, reading ? reader.board!.slots : [], reader.now);
  const candidates = !filters.history && graphId === null && filters.category === "削除候補";
  const picked = candidates && view ? checked.filter(id => view.rows.some(r => r.id === id)) : [];
  useLayoutEffect(() => {
    if (checked.length !== picked.length) check(picked);
  }, [checked, picked]);
  const visible = !!view?.items.some(r => r.key === selected);
  const first = view?.items.find(r => !("local" in r) || r.local.snapshot.integration.reason !== "inspecting")?.key;
  const remote = view?.shared.find(r => r.key === selected);
  const row = !outside && graphId === null ? board?.rows.find(r => r.id === selected) : undefined;
  const { detail, error: detailError } = usePlace(board, row);
  const { actions, read, progress, archive, storage } = operations(board, reload, detail?.row);
  const project = row && view?.projects.get(row.projectId);
  const current = board?.projects.filter(p => p.monitoring) ?? [];
  const graphProject = current.find(p => p.id === graphId) ?? current[0];
  const active = inGraph ? graphProject?.id : filters.project;
  const filter = (patch: Partial<typeof filters>) => { check([]); setFilters(old => ({ ...old, ...patch })); };
  const register = () => { setFolder(""); setDialog("add"); };
  const dismiss = () => setDialog(null);
  const narrowDetail = !wide && !!selected && !inGraph && !outside;
  const returnTo = useRef<string | null>(null);
  const close = () => {
    returnTo.current = selected ?? "search";
    choose(null);
  };
  // 詳細が外れた描画でフォーカスを戻す。次のフレームまで待つと検索への入力を奪う。
  useLayoutEffect(() => {
    if (selected !== null || returnTo.current === null) return;
    (document.getElementById(returnTo.current) ?? document.getElementById("search"))?.focus({ preventScroll: true });
    returnTo.current = null;
  }, [selected]);

  useEffect(() => {
    // PC と共有先だけのプロジェクト・比較先は今回の表示に限る。
    const { pc, ...saved } = filters;
    if (saved.project.startsWith("shared/")) saved.project = "";
    if (saved.target && board?.device && !board.rows.some(r => (r.snapshot.target ?? "未設定") === saved.target)) saved.target = "";
    try { localStorage.setItem("board.filters", JSON.stringify(saved)); } catch { /* 保存できなくても操作を続ける。 */ }
  }, [filters]);
  useLayoutEffect(() => {
    if (!board || inGraph) return;
    const manual = previous.current !== filters;
    previous.current = filters;
    choose(pick(selected, visible, first, manual, wide));
  }, [board, filters, first, visible, wide, selected, inGraph]);
  useEffect(() => {
    if (!board || !view || inGraph) return;
    const pending = combined && !reader.error && (!stateOfReader || stateOfReader === "接続中");
    if (pending) return;
    const lostPC = !filters.history && filters.pc && !view.devices.has(filters.pc);
    const lostProject = filters.project && !view.remoteProjects.has(filters.project) &&
      !board.projects.some(p => p.id === filters.project && (filters.history || p.monitoring));
    if (lostPC || lostProject) filter({ ...(lostPC && { pc: "" }), ...(lostProject && { project: "" }) });
    if (selected?.startsWith("shared/") && !remote) { choose(undefined); showTree(false); }
  }, [board, reader.board, reader.error, filters, inGraph, selected, remote]);
  useLayoutEffect(() => {
    if (!sharedOnly && board && narrowDetail && !obscured) document.querySelector<HTMLButtonElement>(".return-list")?.focus({ preventScroll: true });
  }, [narrowDetail, selected, obscured, board?.generation, sharedOnly]);

  function showList(history: boolean) {
    showOutside(false);
    graph(null);
    dismiss();
    if (history !== filters.history) {
      choose(undefined);
      showTree(false);
      filter({ history, category: "すべて", project: history || current.some(p => p.id === filters.project) ? filters.project : "" });
    } else if (!inGraph) filter({ category: "すべて" });
  }
  const state = status === "ready" ? "監視中" : status === "starting" ? "起動中" :
    status === "restarting" ? "監視停止・再起動中" : "監視停止";
  const startup = status === "starting" || status === "ready";
  const settings = dialog === "settings" || dialog === "startup" || dialog === "sharing" || dialog === "agents";
  const preset = { ...emptyRegistration, path: fromFolder, localOnly: true };
  const registration = dialog === "add" && <Registration initial={fromFolder ? folderDrafts.get(fromFolder) ?? preset : draft}
    actions={fromFolder ? { ...actions, add: async project => {
      await actions.add(project);
      showOutside(false);
      choose(undefined);
      showTree(false);
      filter({ ...initial, history: false, pc: "" });
    } } : actions} onDirty={setRegistering} busy={!board || board.scanning}
    dismiss={value => {
      if (!fromFolder) setDraft(value);
      else {
        const drafts = new Map(folderDrafts);
        if (Object.values(value).some(Boolean) && JSON.stringify(value) !== JSON.stringify(preset)) drafts.set(fromFolder, value);
        else drafts.delete(fromFolder);
        setFolderDrafts(drafts);
      }
      dismiss();
    }} />;
  // 監視の再起動中も同じダイアログを維持し、未保存の本文と編集中の版を失わない。
  const memos = memo && <Memos initial={memo.scope} projects={(board ?? memo.board).projects}
    actions={memoActions((board ?? memo.board).generation)} onDirty={setDirty} close={() => openMemo(undefined)} />;
  if (!board || !view) return <>
    <main className="empty"><Monitor /><h1>この PC</h1>
      <p role="status" aria-label={state}>{startup ? "読み込み中…" : state}</p>
      {error && <p role="alert">{error}</p>}
      {!startup && <button className="primary" onClick={retry}>再試行</button>}
    </main>{registration}{memos}
  </>;

  const projects = !inGraph && filters.history ? board.projects : current;
  const receptionIssue = !!(board.reception.failure || board.reception.overdue) ||
    (["claude", "codex"] as const).some(source => connection(board.reception, source) === "保存失敗");
  const openShared = () => { dismiss(); setSharedOnly(true); };
  const localProject = board.projects.find(p => p.id === filters.project)?.id ?? "";
  const otherPC = combined && !!filters.pc && filters.pc !== localPC;
  const pcName = (pc: string) => deviceName(view.devices, pc);
  const pcLabel = combined ? filters.pc && view.devices.has(filters.pc) ? pcName(filters.pc) : "全 PC" : "この PC";
  const navigation = <nav aria-label="ボード">
    <div className="nav-title"><Brand />
      {dialog === "menu" && <button aria-label="メニューを閉じる" onClick={dismiss}><X /></button>}
    </div>
    <div>
      <button aria-pressed={!outside && !inGraph && !filters.history} onClick={() => showList(false)}><GitBranch />ワークツリー</button>
      <button aria-pressed={outside} onClick={() => {
        graph(null); showOutside(true); dismiss();
      }}><FolderSearch />登録外<b>{board.outside.filter(ongoing).length}</b></button>
      <button aria-pressed={inGraph} onClick={() => {
        showOutside(false);
        graph(current.find(p => p.id === filters.project)?.id ?? current[0]?.id ?? ""); dismiss();
      }}><GitGraph />Git 履歴</button>
      <button aria-pressed={!outside && !inGraph && filters.history} onClick={() => showList(true)}><History />作業履歴</button>
    </div>
    <div>
      <h2>プロジェクト</h2>
      {!inGraph && <button aria-pressed={!outside && !active} onClick={() => { showOutside(false); filter({ project: "" }); dismiss(); }}>
        <LayoutGrid />すべて<b>{view.all}</b>
      </button>}
      {projects.map(p => <button key={p.id} aria-pressed={!outside && active === p.id} title={p.path}
        onClick={() => { showOutside(false); if (inGraph) graph(p.id); else filter({ project: p.id }); dismiss(); }}>
        <ProjectMark project={p} /><span>{p.name}{!p.monitoring && "（停止）"}</span>
        {!inGraph && <b>{view.projectCounts.get(p.id) ?? 0}</b>}
      </button>)}
      {combined && [...view.remoteProjects].map(([id, name]) => <button key={id} aria-pressed={!outside && active === id}
        onClick={() => { showOutside(false); filter({ project: id }); dismiss(); }}>
        <ProjectMark project={{ name }} /><span>{name}（共有）</span><b>{view.projectCounts.get(id) ?? 0}</b>
      </button>)}
    </div>
    <div className="project-actions">
      <button onClick={register}><Plus />プロジェクトを追加</button>
      <button onClick={() => setDialog("settings")}><Settings2 />プロジェクト設定</button>
      <button onClick={() => setDialog("diagnosis")}><Radio />連携診断{receptionIssue && "・要確認"}</button>
    </div>
    <div className="device">
      <button onClick={openShared}><Monitor />共有一覧<span>履歴・通知</span></button>
      <button onClick={() => setDialog("sharing")}><Network />共有設定<span>{board.sharing ?? "共有オフ"}</span></button>
      <button onClick={() => setDialog("startup")}><Monitor />この PC<span>起動と診断</span></button>
    </div>
  </nav>;
  const issues = current.flatMap(p => p.issues.map(i => p.name + "（" + reasons[i] + "）"));
  const warning = error || (!board.git ? "Git を起動できません。インストール後にアプリを再起動してください。" :
    board.maintenanceFailed ? "期限を過ぎた記録を整理できません。保存先と空き容量を確認してください。" :
    board.failed ? "走査に失敗しました。前回の結果を表示しています。" :
    board.partial ? "一部取得不可　" + (issues.join("、") || "取得できなかった項目は詳細に表示しています。") : "");
  const snapshot = detail?.row.snapshot;
  const canSwitch = project?.monitoring && snapshot && !snapshot.bare && !detail?.row.archived;
  const inTree = !!canSwitch && tree;
  const layout = <div className="layout desktop" data-motion={!outside && filters.history ? "off" : "on"} onKeyDown={e => {
    if (e.key === "Escape" && !e.nativeEvent.isComposing && !obscured && !outside && !inGraph && selected && e.target !== document.getElementById("search")) close();
  }}>
    <div className="rail" inert={narrowDetail}>{navigation}</div>
    <div className="compact-bar" inert={narrowDetail}>
      <button aria-label="メニュー" onClick={() => setDialog("menu")}><Menu /><Brand /></button>
      <button onClick={openShared}>共有一覧</button>
      <button aria-label="プロジェクトを追加" onClick={register}><Plus /></button>
      <button aria-label="プロジェクト設定" onClick={() => setDialog("settings")}><Settings2 /></button>
    </div>
    {outside ? <Outside board={board} openChat={openChat} connect={() => setDialog("agents")} register={path => {
      setFolder(path); setDialog("add");
    }} /> : inGraph ? <GitHistory key={board.generation + graphProject?.id} project={graphProject} wide={wide} read={read}
      obscured={obscured} register={register}
      memos={compact => <MemoButton compact={compact} open={() => openMemo({ scope: graphProject?.id ?? "", board })} />} /> : <main>
      <div inert={narrowDetail}>
        <div className="head">
          <div>
            <div className="board-title">
              <h1>{filters.history ? "作業履歴" : "ワークツリー"}</h1>
              {otherPC ? <span className="reader-label">閲覧専用</span> :
                <span className="monitor" role="status" aria-label={state}>{state}</span>}
            </div>
            <p>{pcLabel}<span className="slash"> / </span>{board.projects.find(p => p.id === filters.project)?.name ??
              view.remoteProjects.get(filters.project) ?? "全プロジェクト"}</p>
          </div>
          <div className="actions">
            {otherPC ? <small role="status" title={view.latest ? stamp(view.latest) : ""}>
              {view.latest ? "最終受信 " + clock(view.latest) : "受信待ち"}
            </small> : <>
              <small role="status" title={board.observedAt ? stamp(board.observedAt) : ""}>
                {refreshing ? "Git を走査中…" : board.observedAt ? "最終走査 " + clock(board.observedAt) : "未走査"}
              </small>
              <MemoButton open={() => openMemo({ scope: localProject, board })} />
            </>}
            <button className="primary" onClick={() => {
              if (combined && filters.pc !== localPC) reader.action("refresh");
              if (current.length && !otherPC) void rescan();
            }} disabled={refreshing || (!current.length && (!combined || filters.pc === localPC))}>
              <RefreshCw className={refreshing ? "spin" : ""} />再取得
            </button>
          </div>
        </div>
        {!narrowDetail && notice}
        {warning && <p className="notice warning" role="status">{warning}</p>}
        {board.agentUpdate && seenUpdate !== board.generation && <p className="notice" role="status">
          {board.agentUpdate === "updated" ? "連携先を更新しました。製品を開き直し、フックの信頼状態を確認してください。" :
            "連携先を自動更新できませんでした。"}
          <button className="link" onClick={() => { setSeenUpdate(board.generation); setDialog("agents"); }}>連携設定を開く</button>
          <button className="link" onClick={() => setSeenUpdate(board.generation)}>閉じる</button>
        </p>}
        {chatError && <p className="notice warning" role="alert">{chatError} <button className="link" onClick={() => warnChat("")}>閉じる</button></p>}
        {combined && (!reading || stateOfReader === "切断") && <p className="notice" role="status">
          {reader.error ? "他の PC の情報を取得できません。" : stateOfReader === "切断" ? "接続中の PC はありません。取得済みの作業は前回値です。" :
            !stateOfReader || stateOfReader === "接続中" ? "他の PC に接続中…" : "他の PC を表示できません（" + stateOfReader + "）。"}
          {" "}<button className="link" onClick={openShared}>共有一覧で確認</button>
        </p>}
        {receptionIssue && <p className="notice warning" role="status">
          稼働通知の受信状況を確認してください。<button className="link" onClick={() => setDialog("diagnosis")}>連携診断を開く</button>
        </p>}
        <Metrics filters={filters} view={view} filter={filter} />
      </div>
      <ChatActions.Provider value={{ warn: warnChat, open: (row, target) =>
        openChat({ generation: board.generation, ...placeOf(row), target }) }}>
      <div className={selected ? "content selected" : "content"}>
        <div className="panel list" inert={narrowDetail}>
          <Controls filters={filters} view={view} filter={filter}>
            {combined && <select className="pc-filter" aria-label="PC" value={filters.pc}
              onChange={e => filter({ pc: e.target.value })}>
              <option value="">すべての PC</option>
              {[...view.devices.keys()].map(pc => <option key={pc} value={pc}>{pcName(pc)}</option>)}
            </select>}
          </Controls>
          <ListInfo history={filters.history} count={view.items.length} total={view.counts[0]!}
            selected={filters.scope} choose={scope => filter({ scope })} />
          {combined && !candidates ? <>
            <Labels />
            <div className="rows" aria-label="作業場所の一覧">
              {view.items.map(item => "local" in item ?
                <Row key={item.key} row={item.local} project={view.projects.get(item.local.projectId)!}
                  pc={pcName(localPC)} selected={item.key === selected} choose={choose} /> :
                <SharedRow key={item.key} entry={item} name={pcName(item.slot.pc)} selected={item.key === selected}
                  choose={() => { choose(item.key); showTree(false); }} />)}
            </div>
          </> : <PlaceRows view={view} history={filters.history} candidates={candidates} selected={selected} choose={choose}
            picked={picked} check={check} review={running ? undefined : () => review({ mode: "candidates", ids: picked, generation: board.generation,
              places: view.rows.filter(r => picked.includes(r.id)).map(placeOf) })} />}
          {!view.items.length && <Empty board={board} filters={filters} register={register} hasShared={view.devices.size > 1}
            reset={() => filter({ ...initial, pc: "", history: filters.history })} />}
        </div>
        {selected && (selected.startsWith("shared/") ? <SharedInspector key={selected} notice={notice} entry={remote}
          generation={board.generation} now={reader.now} name={remote ? pcName(remote.slot.pc) : ""}
          wide={wide} close={close} included={visible} tree={tree} showTree={showTree} /> :
        <aside key={selected} className="panel inspector" aria-label="作業場所の詳細">
          {!wide && <button className="return-list" onClick={close}><ArrowLeft />一覧に戻る</button>}
          {!wide && notice}
          <InspectorHead project={project} close={close} tree={inTree} switchView={canSwitch ? showTree : undefined} memos={project &&
            <MemoButton compact open={() => openMemo({ scope: project.id, board })} />} />
          {!visible && <p className="notice" role="status">選択した作業場所は現在の表示条件から外れています。</p>}
          {!row ? <p>現在の一覧にこの場所はありません。作業履歴も確認してください。</p> :
            detailError ? <p role="alert">{detailError}</p> : detail && project ? <>
              <div hidden={inTree}>
                <Inspector actions={actions} progress={progress} detail={detail} project={project} busy={board.scanning}
                  save={archive} moved={close}
                  review={running ? undefined : () => review({ mode: detail.residual ? "residual" : "single", ids: [detail.row.snapshot.worktreeId!], generation: board.generation,
                    places: [{ ...placeOf(detail.row), id: detail.row.snapshot.worktreeId! }],
                    ...(detail.historyActions && { historyKey: detail.historyActions.key }) })}
                  resumed={id => { choose(id); showTree(false); filter({ history: false, pc: "", category: "すべて" }); }} />
              </div>
              {inTree && <WorktreeGraph key={JSON.stringify([snapshot.head, snapshot.branch, snapshot.presence])} snapshot={snapshot} read={read} />}
            </> : <p role="status">詳細を読み込み中…</p>}
        </aside>)}
      </div>
      </ChatActions.Provider>
    </main>}
    {picker && <ChatPicker data={picker} close={() => pickChat(undefined)} />}
    {dialog === "menu" && <Modal className="nav-dialog" label="メニュー" close={dismiss}>{navigation}</Modal>}
    {dialog === "diagnosis" && <Diagnostics board={board} close={dismiss} />}
    {settings && <ProjectSettings projects={board.projects} current={inGraph ? active ?? "" : localProject} busy={board.scanning} save={actions.edit} pick={actions.pick}
      register={register} close={dismiss} initialTab={dialog === "agents" ? "連携" :
        dialog === "startup" ? "起動と診断" : dialog === "sharing" ? "共有設定" : "登録済み"}
      tabs={{ 保存データ: <>
        <Storage projects={board.projects} busy={board.scanning} retention={board.retention} inactivityDays={board.inactivityDays}
          actions={storage} erased={() => { choose(null); filter({ project: "", query: "", target: "" }); }} />
        <Backups generation={board.generation} revision={board.revision} />
      </>, 連携: <Integration key={board.generation} generation={board.generation} />,
        共有設定: <Sharing key={board.generation} board={board} />, 起動と診断: <Startup board={board} /> }} />}
    {cleanup}
  </div>;
  return <>{!sharedOnly && layout}{registration}{memos}<Shared key={board.generation} generation={board.generation}
    active={sharedOnly} reader={reader} wide={wide} back={() => setSharedOnly(false)} /></>;
}

createRoot(document.getElementById("root")!).render(<App />);
