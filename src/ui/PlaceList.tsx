import type { ReactNode } from "react";
import { fromLocal } from "../board-view/model.ts";
import { CandidateBar } from "./Cleanup.tsx";
import { Labels, ListRow, Metric } from "../board-view/List.tsx";
import { Activity, CheckCircle2, FolderMinus, GitBranch, GitMerge, History, LayoutGrid, ListFilter, Plus, Search, TriangleAlert, X } from "lucide-react";
import type { Board, BoardRow, Project } from "../board/model.ts";
import { ActivityCell } from "./Activity.tsx";
import { MainBadge, Result } from "./Detail.tsx";
import { branchName, categories, changed, changes, changeText, isTargetBranch, orders, products, select, stages, titleLabel, trackingText, type Filters } from "./view.ts";

export type Filter = (patch: Partial<Filters>) => void;
export type View = ReturnType<typeof select>;
const icons = [LayoutGrid, TriangleAlert, Activity, GitMerge, CheckCircle2, FolderMinus];
export function Metrics({ filters, view, filter }: { filters: Filters; view: View; filter: Filter }) {
  return <div className={filters.history ? "metrics" : "metrics current"} role="group" aria-label="分類">
    {categories.map((category, i) => {
      if (category === "削除候補" && filters.history) return null;
      return <Metric key={category} label={category} count={view.counts[i]!} index={i} Icon={icons[i]!}
        selected={category === filters.category} choose={() => filter({ category })} />;
    })}
  </div>;
}

export function Controls({ filters, view, filter, children }: { filters: Filters; view: View; filter: Filter; children?: ReactNode }) {
  return <div className="controls">
    <div className="search">
      <Search /><input type="search" id="search" aria-label="検索" placeholder="機能名、次の作業、IDを検索" value={filters.query}
        onChange={e => filter({ query: e.target.value })} />
    </div>
    {children}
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

export function Row({ row, project, selected, choose, pc }: {
  row: BoardRow; project: Project; selected: boolean; choose: (id: string) => void; pc?: string;
}) {
  const { snapshot: s, id } = row;
  const task = row.progress?.task;
  const value = fromLocal(row);
  const { main } = value;
  const rowClass = main ? "grid row main-tree" : "grid row";
  if (s.integration.reason === "inspecting") return <div className={rowClass} aria-busy="true">
    <span className="feature"><small className="caption">{main && <MainBadge />}{project.name}</small>
      <strong>{branchName(s)}</strong><code>{s.path}</code></span>
    <span className="activity">詳細を取得中…</span>
    <span className="comparison"><small>先端</small><code>{s.head?.slice(0, 12) ?? "なし"}</code></span>
    <span className="change">取得中</span>
  </div>;
  return <ListRow value={value} id={id} selected={selected} choose={() => choose(id)} project={project.name}
    caption={pc ? <span>{pc}{(!task || s.bare) && " · " + titleLabel(row)}</span> : task && !s.bare ? undefined : titleLabel(row)}>
    {s.bare ? <span className="bare">作業ファイルなし</span> : <>
      <ActivityCell row={row} />
      <span className="comparison">
        <Result value={s} />
        {isTargetBranch(s) ? <small>
          {s.integration.state === "same" ? <>先端 <code>{s.head?.slice(0, 12)}</code></> :
            s.integration.reason === "unborn" ? "先端なし" : "先端未確認"}
        </small> : <small>→ <code>{s.target ?? "未設定"}</code></small>}
        {s.tracking && <small className="tracking" title="最後に取得したリモート追跡ブランチとの比較">
          <code>{s.tracking.name}</code>
          <b className={s.tracking.distance?.behind ? "warning" : ""}>{trackingText(s.tracking)}</b>
        </small>}
      </span>
      <span className="change">
        <span className={changed(s) === 0 ? "" : "warning"}>{changeText(s)}</span>
        <small>{s.changes ? "追跡 " + s.changes.tracked + " ・ 未追跡 " + s.changes.untracked : "変更数不明"}</small>
      </span>
    </>}
  </ListRow>;
}

export function PlaceRows({ view, history, candidates, selected, choose, picked, check, review }: {
  view: View; history: boolean; candidates: boolean; selected: string | null | undefined; choose: (id: string) => void;
  picked: string[]; check: (ids: string[]) => void; review: () => void;
}) {
  return <>
    {candidates && view.rows.length > 0 && <CandidateBar ids={view.rows.map(row => row.id)} checked={picked} change={check}
      review={review} />}
    <Labels candidates={candidates} history={history} />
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
  </>;
}

export function Empty({ board, filters, reset, register, hasShared }: {
  board: Board; filters: Filters; reset: () => void; register: () => void; hasShared?: boolean;
}) {
  if (board.scanning && !board.rows.length) return <div className="empty">Git を走査しています…</div>;
  if (!filters.history && !hasShared && !board.projects.some(p => p.monitoring)) return <div className="empty">
    <GitBranch /><h2>プロジェクトを登録しましょう</h2>
    <p>ローカルの Git リポジトリを指定すると、メインと追加のワークツリーを一覧で確認できます。</p>
    <button className="primary" onClick={register}><Plus />プロジェクトを登録</button>
  </div>;
  if (!board.rows.length && filters.history) return <div className="empty"><History /><h2>履歴はまだありません</h2>
    <p>完了・中止した作業、保管した作業や場所、登録が終了した場所、監視を停止したプロジェクトが表示されます。</p></div>;
  return <div className="empty">
    <ListFilter /><h2>条件に一致する作業場所はありません</h2>
    {filters.category === "稼働中" && <p>フックで処理中または承認要求を確認した場所を表示します。</p>}
    {filters.category === "取り込み待ち" && <p>取り込み待ちの報告があり、まだ履歴内と確認できない場所を表示します。</p>}
    {filters.category === "削除候補" && <p>完了報告と先端が一致し、取り込み済みで変更がなく、稼働の停止を確認できた追加ワークツリーが対象です。候補外でも詳細から個別に確認できます。</p>}
    <button className="secondary" onClick={reset}><X />絞り込みを解除</button>
  </div>;
}
