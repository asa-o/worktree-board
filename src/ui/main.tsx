import { fromLocal, pick } from "../board-view/model.ts";
import { Priority } from "../board-view/Reading.tsx";
import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type KeyboardEvent } from "react";
import { createRoot } from "react-dom/client";
import {
  Activity, CheckCircle2, CircleHelp, GitBranch, GitGraph, GitMerge, History, LayoutGrid, ListFilter,
  FolderMinus, Monitor, Plus, Radio, RefreshCw, Search, Settings2, TriangleAlert, X,
} from "lucide-react";
import type { Board, BoardRow, Project } from "../board/model.ts";
import { reasons } from "../git/labels.ts";
import { animateOnOpen, useBoard } from "./api.ts";
import { ActivityCell, connection, Diagnostics } from "./Activity.tsx";
import { Inspector, InspectorHead, MainBadge, ProjectMark, Result } from "./Detail.tsx";
import { GitHistory, WorktreeGraph } from "./GitHistory.tsx";
import { emptyRegistration, Modal, Registration, Settings } from "./Settings.tsx";
import {
  branchName, categories, changed, changes, changeText, clock, initial, isMain, isTargetBranch,
  loadFilters, monthDay, orders, products, scopes, select, stages, stamp, type Filters,
} from "./view.ts";
import "./style.css";
import { MemoButton, Memos } from "./Memos.tsx";
import { CandidateBar, Cleanup, type Selection } from "./Cleanup.tsx";

type Filter = (patch: Partial<Filters>) => void;
type View = ReturnType<typeof select>;
const icons = [LayoutGrid, TriangleAlert, Activity, GitMerge, CheckCircle2, FolderMinus];
function media(query: string) {
  const condition = matchMedia(query);
  return {
    subscribe(render: () => void) {
      condition.addEventListener("change", render);
      return () => condition.removeEventListener("change", render);
    },
    matches: () => condition.matches,
  };
}
const wideScreen = media("(min-width: 1201px)");
const reduceMotion = media("(prefers-reduced-motion: reduce)");
type Motion = "auto" | "on" | "off";
function loadMotion(): Motion {
  if (animateOnOpen) return "on";
  try {
    const motion = localStorage.getItem("board.motion");
    if (motion === "on" || motion === "off") return motion;
  } catch { /* 保存できない場合は端末の設定を使う。 */ }
  return "auto";
}

function Navigation({ board, view, filter, filters, register, settings, graphId, showGraph }: {
  board: Board; view: View; filter: Filter; filters: Filters; register: () => void; settings: () => void;
  graphId: string | null; showGraph: (id: string | null) => void;
}) {
  const graph = graphId !== null;
  const projects = board.projects.filter(p => p.monitoring || (!graph && (filters.history || p.id === filters.project)));
  const selected = graphId ?? filters.project;
  function showList(history: boolean) {
    showGraph(null);
    filter({ history, category: graph && history === filters.history ? filters.category : "すべて" });
  }
  function choose(id: string) {
    if (graph) showGraph(id);
    else filter({ project: id });
  }
  return <nav aria-label="ボード">
    <div className="brand"><GitBranch />Worktree Board</div>
    <div className="switch">
      <button aria-pressed={!graph && !filters.history} onClick={() => showList(false)}><GitBranch />ワークツリー</button>
      <button aria-pressed={graph} onClick={() => showGraph(
        projects.find(p => p.monitoring && p.id === selected)?.id ?? projects.find(p => p.monitoring)?.id ?? ""
      )}><GitGraph />Git 履歴</button>
      <button aria-pressed={!graph && filters.history} onClick={() => showList(true)}><History />作業履歴</button>
    </div>
    <div className="projects">
      <h2>プロジェクト</h2>
      {!graph && <button aria-pressed={!selected} onClick={() => choose("")}><LayoutGrid />すべて<b>{view.all}</b></button>}
      {projects.map(p => <button key={p.id} onClick={() => choose(p.id)} aria-pressed={selected === p.id}
        title={p.name + "　" + p.path}><ProjectMark project={p} /><span>{p.name}{!p.monitoring && "（停止）"}</span>
        {!graph && <b>{view.projectCounts.get(p.id) ?? 0}</b>}</button>)}
    </div>
    <select className="mobile" aria-label="プロジェクト" value={selected} onChange={e => choose(e.target.value)}>
      {!graph && <option value="">全プロジェクト（{view.all}）</option>}
      {graph && !projects.length && <option value="">プロジェクトなし</option>}
      {projects.map(p => <option key={p.id} value={p.id}>{p.name}{!graph && "（" + (view.projectCounts.get(p.id) ?? 0) + "）"}</option>)}
    </select>
    <div className="project-actions">
      <button onClick={register} aria-label="プロジェクトを追加" title="プロジェクトを追加">
        <Plus /><span><span>プロジェクトを</span>追加</span>
      </button>
      <button onClick={settings} aria-label="プロジェクト設定" title="プロジェクト設定">
        <Settings2 /><span><span>プロジェクト</span>設定</span>
      </button>
    </div>
    <div className="connections">
      <h2>連携状態</h2>
      {(["claude", "codex"] as const).map(source =>
        <p key={source}>{products[source]}<span data-status={connection(board.reception, source)}>
          {connection(board.reception, source)}</span></p>)}
      <p><Monitor />ローカル環境</p>
    </div>
  </nav>;
}

function Metrics({ filters, view, filter }: { filters: Filters; view: View; filter: Filter }) {
  return <div className={filters.history ? "metrics" : "metrics current"} role="group" aria-label="分類">
    {categories.map((category, i) => {
      if (category === "削除候補" && filters.history) return null;
      const Icon = icons[i]!;
      return <button key={category} aria-pressed={category === filters.category} onClick={() => filter({ category })}>
        <span>{category}<b>{view.counts[i]}</b></span>
        <span className={"tile color" + i}><Icon /></span>
      </button>;
    })}
  </div>;
}

function Controls({ filters, view, filter }: { filters: Filters; view: View; filter: Filter }) {
  return <div className="controls">
    <div className="search">
      <Search /><input type="search" id="search" aria-label="検索" placeholder="機能名、次の作業、IDを検索" value={filters.query}
        onChange={e => filter({ query: e.target.value })} />
    </div>
    <select value={filters.source} aria-label="担当" onChange={e => filter({ source: e.target.value as Filters["source"] })}>
      <option value="">全担当</option>{Object.entries(products).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
    </select>
    <select value={filters.stage} aria-label="作業段階" onChange={e => filter({ stage: e.target.value as Filters["stage"] })}>
      <option value="">全段階</option>{Object.entries(stages).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
    </select>
    <select value={filters.change} aria-label="変更の有無" onChange={e => filter({ change: e.target.value as Filters["change"] })}>
      {changes.map(value => <option key={value}>{value}</option>)}
    </select>
    <select value={filters.target} aria-label="比較先" onChange={e => filter({ target: e.target.value })}>
      <option value="">すべての比較先</option>
      {view.targets.map(target => <option key={target}>{target}</option>)}
    </select>
    <select value={filters.order} aria-label="並び順" onChange={e => filter({ order: e.target.value as Filters["order"] })}>
      {orders.map(value => <option key={value} value={value}>{filters.history && value === "最終活動順" ? "記録順" : value}</option>)}
    </select>
  </div>;
}

function ListInfo({ filters, view, filter, motion, setMotion, reduced }: {
  filters: Filters; view: View; filter: Filter; motion: Motion; setMotion: (value: Motion) => void; reduced: boolean;
}) {
  const [explain, setExplain] = useState(false);
  return <>
    <div className="list-info">
      <span role="status">{view.rows.length}件を表示　/　全 {view.counts[0]}件</span>
      <button className="order-help" aria-expanded={explain} aria-controls="order-guide" onClick={() => setExplain(!explain)}>
        <CircleHelp />優先順位の基準
      </button>
      {!filters.history && <label className="motion-setting">状態の動き
        <select value={motion} onChange={e => setMotion(e.target.value as Motion)}>
          <option value="auto">自動（{reduced ? "オフ" : "オン"}）</option>
          <option value="on">オン</option>
          <option value="off">オフ</option>
        </select>
      </label>}
      <div className="scope" role="group" aria-label="作業場所の種類">
        {scopes.map(scope => <button key={scope} aria-pressed={scope === filters.scope}
          onClick={() => filter({ scope })}>{scope}</button>)}
      </div>
    </div>
    <div id="order-guide" hidden={!explain}>
      <p>要確認の理由から、各行に当てはまる最も高い順位を自動で付けます。</p>
      <ol>
        <li>競合・複数セッションの同時稼働・検証失敗</li>
        <li>回答待ち・操作待ち・承認要求・レビューなどの判断待ち・取り込み待ち</li>
        <li>Git の状態や報告との食い違い</li>
        <li>報告なし・長期停滞・更新途絶</li>
      </ol>
      <p>「要確認を優先」では、同じ順位なら{filters.history ? "記録" : "最終活動"}が新しい順に並び、要確認のない行は最後に並びます。</p>
    </div>
  </>;
}

function Row({ row, project, selected, choose }: {
  row: BoardRow; project: Project; selected: boolean; choose: (id: string) => void;
}) {
  const { snapshot: s, id } = row;
  const task = row.progress?.task;
  const value = fromLocal(row);
  const { at, main } = value;
  const rowClass = main ? "grid row main-tree" : "grid row";
  if (s.integration.reason === "inspecting") return <div className={rowClass} aria-busy="true">
    <span className="feature"><small className="caption">{main && <MainBadge />}{project.name}</small>
      <strong>{branchName(s)}</strong><code>{s.path}</code></span>
    <span className="activity">詳細を取得中…</span>
    <span className="comparison"><small>先端</small><code>{s.head?.slice(0, 12) ?? "なし"}</code></span>
    <span className="change">取得中</span>
  </div>;
  function move(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const current = event.currentTarget.closest(".candidate-row") ?? event.currentTarget;
    const next = event.key === "ArrowUp" ? current.previousElementSibling : current.nextElementSibling;
    if (next instanceof HTMLButtonElement) next.focus();
    else next?.querySelector<HTMLButtonElement>(".row")?.focus();
  }
  return <button id={id} className={rowClass} aria-pressed={selected} onClick={event => {
    choose(id);
    if (event.detail === 0 && wideScreen.matches()) {
      requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".inspector-head .icon")?.focus());
    }
  }} onKeyDown={move}>
    <span className="feature">
      <small className={task && !main ? "mobile" : "caption"}>
        {main && <MainBadge />}{s.bare ? "管理用リポジトリ" : task ? "機能名" : "先端の件名"}
      </small>
      <strong>{value.title}</strong>
      <span className="branch"><ProjectMark project={project} />
        <span>{project.name}{!s.bare && <><span className="slash"> / </span><code>{branchName(s)}</code></>}</span>
      </span>
      <Priority value={value} />
    </span>
    {s.bare ? <span className="bare">作業ファイルなし</span> : <>
      <ActivityCell row={row} />
      <span className="comparison">
        <Result value={s} />
        {isTargetBranch(s) ? <small>
          {s.integration.state === "same" ? <>先端 <code>{s.head?.slice(0, 12)}</code></> :
            s.integration.reason === "unborn" ? "先端なし" : "先端未確認"}
        </small> : <small>→ <code>{s.target ?? "未設定"}</code></small>}
      </span>
      <span className="change">
        <span className={changed(s) === 0 ? "" : "warning"}>{changeText(s)}</span>
        <small>{s.changes ? "追跡 " + s.changes.tracked + " ・ 未追跡 " + s.changes.untracked : "変更数不明"}</small>
      </span>
    </>}
    {at ? <time className="row-time" dateTime={at} title={value.basis + " " + stamp(at)}>
      <span>{monthDay(at)}</span> {clock(at)}
    </time> : <span className="row-time" title="活動日時が不明です">—</span>}
  </button>;
}

function Empty({ board, filters, reset, register }: {
  board: Board; filters: Filters; reset: () => void; register: () => void;
}) {
  if (board.scanning && !board.rows.length) return <div className="empty">Git を走査しています…</div>;
  if (!filters.history && !board.projects.some(p => p.monitoring)) return <div className="empty">
    <GitBranch /><h2>プロジェクトを登録しましょう</h2>
    <p>ローカルの Git リポジトリを指定すると、メインと追加のワークツリーを一覧で確認できます。</p>
    <button className="primary" onClick={register}><Plus />プロジェクトを登録</button>
  </div>;
  if (!board.rows.length && filters.history) return <div className="empty"><History /><h2>履歴はまだありません</h2>
    <p>完了・中止・保管した作業、登録が終了した場所や監視を停止したプロジェクトが表示されます。</p></div>;
  return <div className="empty">
    <ListFilter /><h2>条件に一致する作業場所はありません</h2>
    {filters.category === "稼働中" && <p>フックで処理中または承認要求を確認した場所を表示します。</p>}
    {filters.category === "取り込み待ち" && <p>取り込み待ちの報告があり、まだ履歴内と確認できない場所を表示します。</p>}
    {filters.category === "削除候補" && <p>完了報告と先端が一致し、取り込み済みで変更がなく、稼働の停止を確認できた追加ワークツリーが対象です。候補外でも詳細から個別に確認できます。</p>}
    <button className="secondary" onClick={reset}><X />絞り込みを解除</button>
  </div>;
}

function App() {
  const [filters, setFilters] = useState(loadFilters);
  const [graphId, showGraph] = useState<string | null>(null);
  // undefined は選べる行を待っている状態。明示的に閉じた場合は null のままにする。
  const [selected, choose] = useState<string | null>();
  const [tree, showTree] = useState(false);
  const wide = useSyncExternalStore(wideScreen.subscribe, wideScreen.matches);
  const reduced = useSyncExternalStore(reduceMotion.subscribe, reduceMotion.matches);
  const [motion, setMotion] = useState(loadMotion);
  const animate = motion === "auto" ? !reduced : motion === "on";
  const [dialog, setDialog] = useState<"register" | "settings" | null>(null);
  const [draft, setDraft] = useState(emptyRegistration);
  const [memoScope, openMemos] = useState<string | null>(null);
  const [cleanup, review] = useState<Selection | null>(null);
  const [checked, check] = useState<string[]>([]);
  const [diagnosis, showDiagnosis] = useState(false);
  const [message, setMessage] = useState("");
  const [refreshing, setRefreshing] = useState(false);
  const previousFilters = useRef(filters);
  const { board, detail, error, detailError, save, refresh } = useBoard(filters.history, graphId === null ? selected ?? null : null);
  const connected = !!board;
  useEffect(() => {
    if (!connected) return;
    try { localStorage.setItem("board.motion", motion); } catch { /* このタブでは切り替えられる。 */ }
  }, [connected, motion]);
  const view = board && select(board, filters);
  const candidates = !filters.history && filters.category === "削除候補";
  const visible = candidates && view ? view.rows.map(r => r.id) : [];
  const picked = checked.filter(id => visible.includes(id));
  useLayoutEffect(() => { check([]); }, [graphId]);
  useLayoutEffect(() => {
    if (checked.length !== picked.length) check(picked);
  }, [checked, picked]);
  const firstRow = view?.rows.find(row => row.snapshot.integration.reason !== "inspecting")?.id;
  const inList = view?.rows.some(row => row.id === selected);
  const filter: Filter = patch => {
    check([]);
    setFilters(previous => ({ ...previous, ...patch }));
  };
  useEffect(() => {
    try { localStorage.setItem("board.filters", JSON.stringify(filters)); } catch { /* 保存は任意。 */ }
  }, [filters]);
  useLayoutEffect(() => {
    if (!board) return;
    // 表示条件を操作したときだけ選び直す。走査や通知で条件から外れた行は保持する。
    const filtersChanged = previousFilters.current !== filters;
    previousFilters.current = filters;
    choose(pick(selected, !!inList, firstRow, filtersChanged, wide));
  }, [board, filters, firstRow, inList, wide, selected]);
  useEffect(() => {
    if (board && filters.project && !board.projects.some(p => p.id === filters.project)) filter({ project: "" });
  }, [board, filters.project]);

  function close() {
    choose(null);
    requestAnimationFrame(() => (document.getElementById(selected ?? "") ?? document.getElementById("search"))?.focus());
  }
  async function rescan() {
    setMessage("");
    setRefreshing(true);
    try { await save("rescan", {}); }
    catch (e) { setMessage((e as Error).message); }
    finally { setRefreshing(false); }
  }
  const register = () => setDialog("register");
  const dismiss = () => setDialog(null);
  if (!board || !view) return <main className="empty" role="status">{error || "読み込み中…"}
    {error && <button className="secondary" onClick={refresh}>再試行</button>}</main>;

  const projects = board.projects.filter(p => p.monitoring);
  const graph = graphId !== null;
  const graphProject = projects.find(p => p.id === graphId) ?? projects[0];
  const current = board.projects.find(p => p.id === filters.project);
  const project = detail && view.projects.get(detail.row.projectId);
  const conditions = [
    filters.history ? "作業履歴" : "ワークツリー", current?.name, filters.scope !== "すべて" && filters.scope, filters.query,
    filters.source && products[filters.source], filters.stage && stages[filters.stage],
    filters.category !== "すべて" && filters.category, filters.change !== changes[0] && filters.change, filters.target,
  ].filter(Boolean).join("・");
  const snapshot = detail?.row.snapshot;
  const canSwitch = !filters.history && project?.monitoring && snapshot && !snapshot.bare && !detail?.row.archived;
  const inTree = !!canSwitch && tree;
  const inspector = selected && <>
    <InspectorHead project={project} close={close} tree={inTree} switchView={canSwitch ? showTree : undefined}
      memos={project && <MemoButton compact open={() => openMemos(project.id)} />} />
    {detailError ? <p className="warning">{detailError}</p> : detail && project ? <>
      {!inList &&
        <p className="notice">選択した作業場所は「{conditions}」の表示条件から外れています。</p>}
      <div hidden={inTree}>
        <Inspector key={selected} detail={detail} project={project} busy={board.scanning} save={save}
          review={() => review({ mode: "single", ids: [detail.row.snapshot.worktreeId!],
            ...(detail.historyActions && { historyKey: detail.historyActions.key }) })}
          resumed={id => { choose(id); showTree(false); filter({ history: false, category: "すべて" }); }} />
      </div>
      {inTree && <WorktreeGraph key={JSON.stringify([selected, snapshot.branch, snapshot.head, snapshot.presence])} snapshot={snapshot} />}
    </> : <p>詳細を読み込み中…</p>}
  </>;
  const issues = projects.flatMap(p => p.issues.map(i => p.name + "（" + reasons[i] + "）"));
  const receptionIssue = board.reception.overdue || board.reception.failure || (["claude", "codex"] as const)
    .some(source => connection(board.reception, source) === "保存失敗");
  const warning = error || message || (board.maintenanceFailed ? "期限を過ぎた記録を整理できません。保存先と空き容量を確認してください。" :
    board.failed ? "再取得に失敗しました。前回の記録を表示しています。" :
    board.partial ? "一部取得不可　" + (issues.join("、") || "取得できなかった項目は詳細に表示しています。") : "");
  return <div className="layout" data-motion={animate && !filters.history ? "on" : "off"} onKeyDown={event => {
    if (event.key === "Escape" && wide && selected && !graph && !dialog && !diagnosis && !cleanup && memoScope === null &&
        event.target !== document.getElementById("search")) close();
  }}>
    <Navigation board={board} view={view} filters={filters} filter={filter} register={register} settings={() => setDialog("settings")}
      graphId={graph ? graphProject?.id ?? "" : null} showGraph={showGraph} />
    {graph ? <GitHistory key={graphProject?.id} project={graphProject} wide={wide} obscured={!!dialog} register={register}
      openMemos={() => openMemos(graphProject?.id ?? "")} /> : <main>
      <div className="head">
        <div>
          <h1>{filters.history ? "作業履歴" : "ワークツリー"}
            <button className={receptionIssue ? "tag error" : "tag"} onClick={() => showDiagnosis(true)}>
              <Radio />連携診断{receptionIssue && "・要確認"}</button>
          </h1>
          <p>{current?.name ?? (filters.history ? "全プロジェクト" : "全" + projects.length + "プロジェクト")}<span className="slash"> / </span>
            {filters.history ? "保存した記録" : filters.scope === "すべて" ? "メインと追加の作業場所" : filters.scope}</p>
        </div>
        <div className="actions">
          <small role="status">{refreshing ? "Git を走査中…" : !board.observedAt && !board.scanning && "未走査"}</small>
          <MemoButton open={() => openMemos(current?.id ?? "")} />
          <button className="primary" disabled={refreshing || !projects.length} onClick={rescan}>
            <RefreshCw className={refreshing ? "spin" : ""} />再取得</button>
        </div>
      </div>
      {warning && <p className="notice warning" role="status">{warning}</p>}
      <Metrics filters={filters} view={view} filter={filter} />
      <div className={selected ? "content selected" : "content"}>
        <div className="panel list">
          <Controls filters={filters} view={view} filter={filter} />
          <ListInfo filters={filters} view={view} filter={filter} motion={motion} setMotion={setMotion} reduced={reduced} />
          {visible.length > 0 && <CandidateBar ids={visible} checked={picked} change={check}
            review={() => review({ mode: "candidates", ids: picked })} />}
          <div className={candidates ? "grid labels candidate-labels" : "grid labels"}>
            <span>機能名 / ブランチ</span><span>担当 / 段階</span>
            <span>取り込み / 先端</span><span>未コミット</span><span>{filters.history ? "記録" : "最終活動"}</span>
          </div>
          <div className="rows" aria-label="作業場所の一覧">
            {view.rows.map(row => {
              const project = view.projects.get(row.projectId)!;
              const line = <Row key={row.id} row={row} project={project} selected={row.id === selected} choose={choose} />;
              if (!candidates) return line;
              const marked = picked.includes(row.id);
              return <div key={row.id} className="candidate-row">
                <label className="cleanup-check">
                  <input type="checkbox" aria-label={project.name + " の " + (row.snapshot.branch ?? row.snapshot.path) + " を選択"}
                    checked={marked} disabled={!marked && picked.length >= 100}
                    onChange={() => check(marked ? picked.filter(id => id !== row.id) : [...picked, row.id])} />
                </label>
                {line}
              </div>;
            })}
          </div>
          {!view.rows.length && <Empty board={board} filters={filters} register={register}
            reset={() => filter({ ...initial, history: filters.history })} />}
        </div>
        {selected && (wide || (!dialog && !diagnosis)) && (wide ?
          <aside key={selected} className="panel inspector" aria-label="作業場所の詳細">{inspector}</aside> :
          <Modal drawer close={close} label="作業場所の詳細"><div className="inspector">{inspector}</div></Modal>)}
      </div>
    </main>}
    {dialog === "register" && <Registration initial={draft} busy={board.scanning} save={save}
      dismiss={value => { setDraft(value); dismiss(); }} />}
    {dialog === "settings" && <Settings projects={board.projects} current={graph ? graphProject?.id ?? "" : filters.project} register={register}
      retention={board.retention} inactivityDays={board.inactivityDays} busy={board.scanning}
      erased={() => { choose(null); filter({ project: "", query: "", target: "" }); }}
      close={dismiss} save={save} />}
    {diagnosis && <Diagnostics board={board} close={() => showDiagnosis(false)} />}
    {memoScope !== null && <Memos initial={memoScope} projects={board.projects} close={() => openMemos(null)} />}
    {cleanup && <Cleanup selection={cleanup} close={() => review(null)} finished={result => {
      check([]);
      if (!result || result.results.some(r => r.id === detail?.row.snapshot.worktreeId && r.removed)) choose(undefined);
      refresh();
    }} />}
  </div>;
}

createRoot(document.getElementById("root")!).render(<App />);
