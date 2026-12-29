import { WorktreeGraph } from "./Graphs.tsx";
import { Timeline } from "./Timeline.tsx";
import { useLayoutEffect, useRef, useState } from "react";
import { ArrowLeft, ChevronRight, GitBranch } from "lucide-react";
import { reasons } from "../git/labels.ts";
import { stages, states, products, results, orders } from "../board-view/labels.ts";
import { compare, pick } from "../board-view/model.ts";
import { Changes, GitResult, gitLabels, MainBadge, Priority } from "../board-view/Reading.tsx";
import { fieldLabels } from "../cloud-contract/labels.ts";
import { ago, format, type Entry } from "./data.ts";
import type { Navigation } from "./navigation.ts";
import type { Summary } from "../cloud-contract/owner.ts";

const typeFields = Object.keys(fieldLabels) as (keyof typeof fieldLabels)[];
const presence = { registered: "登録中", unavailable: "取得不可", missing: "所在要確認" };
const head = { same: "報告時と一致", changed: "報告後に変更あり", otherPlaceChanged: "報告場所と異なる先端", unknown: "未照合" };

function Detail({ entry, close, nav, enabled }: { entry: Entry; close: () => void; nav: Navigation; enabled: boolean }) {
  const tree = nav.page.tree;
  const { r, slot, value: v } = entry;
  const t = r.task, c = v.changes;
  return <article className="detail" id={"detail-" + entry.key}>
    <button className="plain" onClick={close}><ArrowLeft />一覧へ戻る</button>
    <small>{entry.group}　/　{entry.pc.name}　·　{v.git === "bare" ? "管理元" : v.main ? "メイン" : "追加"}</small>
    <h2>{v.title}</h2>
    <code>{v.branch}</code>
    <small>{entry.status} · 最終受信 {format(entry.received)}</small>
    <nav aria-label="作業場所の表示">
      <button aria-pressed={!tree} onClick={() => tree && nav.go({ tree: false }, true)}>詳細</button>
      <button aria-pressed={tree} onClick={() => !tree && nav.go({ tree: true })}>Git ツリー</button>
    </nav>
    <div hidden={!tree}><WorktreeGraph entry={entry} nav={nav} enabled={enabled} /></div>
    <div className="reading" hidden={tree}>
    <Priority value={v} />
    <small>最終活動 {v.at ? format(v.at) : "不明"} · {v.basis}</small>
    <h3>稼働と報告</h3>
    {!v.activity.length && <p>稼働の記録なし</p>}
    {v.activity.map((a, i) => <div key={i}>
      {products[a.source]} · {a.child ? "子" : "親"} · {states[a.state]}{a.state === "awaiting_action" && "（推定）"}{a.awaitingReply && "・回答待ち"} × {a.count}
      <small>{format(a.at)}</small>
    </div>)}
    {!entry.detail && <small>稼働の詳細は{!entry.grant ? "旧版で取得不可" : entry.grant.options.includes("detail") ?
      "容量超過または未取得" : "共有対象外"}</small>}
    {r.missingReport && <b>今回の報告なし</b>}
    {r.stalled && <b>長期停滞</b>}
    {t ? <div><b>{stages[t.stage]}</b> · 検証 {results[t.verification]}
      <small>{products[t.source]} · 版 {t.revision} · {format(t.reportedAt)}</small></div> : <p>未報告</p>}
    <p>競合 {r.issues.conflicts}　保留 {r.issues.pending}　先端不一致 {r.issues.outdated}</p>
    <dl>{typeFields.filter(k => k !== "title" || !r.text?.title).map(k => <div key={k}><dt>{fieldLabels[k]}</dt>
      <dd>{r.text?.[k] ?? (slot.fields.includes(k) ? "記録なし・除外" : "共有対象外")}</dd></div>)}</dl>
    <h3>Git と所在</h3>
    <p><GitResult status={v.git} /> · {reasons[r.git.reason]}<br />{head[r.git.headCheck]} · {presence[r.presence]}</p>
    {entry.detail && <p>{entry.detail.detached && "detached HEAD · "}独自 {entry.detail.ahead ?? "不明"} · 遅れ {entry.detail.behind ?? "不明"}
      <br />比較先と手元の追跡参照　{{ same: "一致", different: "異なる", unknown: "未照合" }[entry.detail.tracking]}</p>}
    {c ? <Changes value={c} /> : <p>変更件数は取得不可</p>}
    <small>Git 観測　{format(r.observedAt)}</small>
    <Timeline entry={entry} active={!tree && nav.page.tab === "作業"} />
    </div>
  </article>;
}

const all = { pc: "", group: "", product: "", stage: "", activity: "", result: "", git: "", kind: "", query: "", order: orders[0] as string };
const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
export function Work({ data, history, rows, nav, scope, filter, now }: {
  history: boolean; data: Summary; rows: Entry[]; nav: Navigation; scope: string; filter: (scope: string) => void; now: number;
}) {
  const [f, edit] = useState(all);
  const [expanded, expand] = useState(false);
  const extra = [f.product, f.activity, f.stage, f.result, f.git].filter(Boolean).length;
  const { page: { selected }, go, back } = nav;
  const terms = normalize(f.query).trim().split(/\s+/);
  const match = rows.filter(e => {
    const { value: v, r } = e;
    const active = v.activity;
    const text = normalize([e.group, e.pc.name, v.title, ...Object.values(r.text ?? {}), v.reason,
      stages[v.stage], results[v.verification], gitLabels[v.git], presence[r.presence], r.task && products[r.task.source],
      ...active.flatMap(a => [products[a.source], states[a.state], a.awaitingReply && "回答待ち"])].filter(Boolean).join(" "));
    return (!f.pc || e.pc.deviceId === f.pc) && (!f.group || e.slot.groupId === f.group) &&
      (!f.kind || v.git !== "bare" && v.main === (f.kind === "メインのみ")) &&
      (!f.product || r.task?.source === f.product || active.some(a => a.source === f.product)) &&
      (!f.stage || v.stage === f.stage) && (!f.result || v.verification === f.result) && (!f.git || v.git === f.git) &&
      (!f.activity || active.some(a => a.state === f.activity || f.activity === "awaiting_answer" && a.awaitingReply)) &&
      terms.every(q => text.includes(q)) &&
      (scope === "すべて" || (scope === "要確認" ? e.review : scope === "稼働中" ? e.running : e.status === "通信途絶"));
  }).sort((a, b) => (f.order === orders[0] ? Number(b.fresh) - Number(a.fresh) : 0) || compare(a.value, b.value, f.order));
  const detail = rows.find(e => e.key === selected);
  const visible = match.some(e => e.key === selected);
  const previous = useRef({ f, scope });
  useLayoutEffect(() => {
    const manual = f !== previous.current.f || scope !== previous.current.scope;
    previous.current = { f, scope };
    const next = pick(selected || null, visible, match[0]?.key, manual, matchMedia("(min-width: 801px)").matches);
    if (manual && selected && !visible) go({ selected: next === selected ? "" : next ?? "", tree: false }, true);
  }, [f, scope]);
  function select(key: keyof typeof all, label: string, list: string[][]) {
    return <select aria-label={label} value={f[key]} onChange={e => edit({ ...f, [key]: e.target.value })}>
      {key !== "order" && <option value="">{label}</option>}
      {list.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
    </select>;
  }
  const close = () => nav.page.tree ? go({ selected: "", tree: false }, true) : back({ selected: "", tree: false });
  return <div className={"work" + (selected ? " showing" : "")}>
    <section>
      <div className={"filters" + (expanded ? " expanded" : "")}>
        {select("pc", "すべての PC", data.devices.map(d => [d.deviceId, d.name]))}
        {select("group", "プロジェクト", data.groups.map(g => [g.groupId, g.name]))}
        {select("kind", "作業場所", ["メインのみ", "追加のみ"].map(s => [s, s]))}
        {select("order", "並び順", orders.map(s => [s, s]))}
        <input type="search" aria-label="検索" placeholder="共有された項目を検索" value={f.query} onChange={e => edit({ ...f, query: e.target.value })} />
        <button className="filter-toggle" aria-expanded={expanded} aria-controls="extra" onClick={() => expand(!expanded)}>
          {expanded ? "詳細条件を閉じる" : "詳細条件を開く"}{extra > 0 && `（${extra}件を適用中）`}
        </button>
        <div id="extra">
        {select("product", "製品・報告者", Object.entries(products))}
        {select("activity", "稼働", Object.entries(states))}
        {select("stage", "作業段階", Object.entries(stages))}
        {select("result", "検証", Object.entries(results))}
        {select("git", "Git 判定", Object.entries(gitLabels))}
        </div>
      </div>
      <div className="line heading"><h2>{scope} <small>{match.length} 件</small></h2>
        <button className="plain" onClick={() => { edit(all); filter("すべて"); }}>絞り込みを解除</button></div>
      {!match.length && <article>{!data.devices.length ? "まだ PC が登録されていません。" : "該当する作業はありません。"}</article>}
      {match.map(({ value: v, ...e }) => <button className={"work-row" + (e.key === selected ? " selected" : "")} key={e.key}
        id={"row-" + e.key} aria-current={e.key === selected} onClick={() => go({ selected: e.key, tree: false }, !!selected)}>
        <span className="line"><small>{v.main ? <MainBadge /> : <GitBranch />} {e.group}　/　{e.pc.name}</small>
          <small title={v.basis}>{v.at ? "最終活動 " + ago(v.at, now) : "活動日時不明"}</small></span>
        <strong>{v.title} <ChevronRight /></strong>
        {v.branch && <code>{v.branch}</code>}
        <Priority value={v} />
        <span className="badges">
          {!e.fresh && <span className="warn">{e.status} · 前回 {format(e.received)}</span>}
          {v.activity.map((a, i) => <span key={i} className={e.running ? "live" : ""}>{products[a.source]} {states[a.state]}{a.awaitingReply && "・回答待ち"}</span>)}
          <span>{stages[v.stage]}</span><span>検証 {results[v.verification]}</span>
          <GitResult status={v.git} /><span>{presence[e.r.presence]}</span>
          {v.changes && <span>変更 {v.changes.tracked + v.changes.untracked}件</span>}
        </span>
      </button>)}
    </section>
    <aside>{detail ? <>
      {!visible && <p role="status">現在は絞り込み対象外</p>}
      <Detail nav={nav} enabled={history} key={selected} entry={detail} close={close} /></> :
      <article><h3>作業の詳細</h3>{selected && <button onClick={close}>一覧へ戻る</button>}
        <p>{selected ? "この作業場所は現在の共有一覧にありません。" : "一覧から作業を選ぶと、報告の内容と Git の観測結果を確認できます。"}</p></article>}</aside>
  </div>;
}
