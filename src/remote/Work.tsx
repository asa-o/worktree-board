import { WorktreeGraph } from "./Graphs.tsx";
import { Timeline } from "./Timeline.tsx";
import { useLayoutEffect, useRef, useState } from "react";
import { Activity, CheckCircle2, FileText, GitGraph, GitMerge, LayoutGrid, Monitor, Search, SlidersHorizontal, TriangleAlert, X } from "lucide-react";
import { reasons } from "../git/labels.ts";
import { stages, states, products, results, orders } from "../board-view/labels.ts";
import { connection } from "../cloud-contract/notices.ts";
import { Labels, ListInfo, ListRow, Metric, ProjectMark, type useMotion, wideScreen } from "../board-view/List.tsx";
import { live } from "../board-view/local.ts";
import { compare, pick } from "../board-view/model.ts";
import { Changes, GitResult, gitLabels, Priority, SessionState } from "../board-view/Reading.tsx";
import { fieldLabels } from "../cloud-contract/labels.ts";
import { format, type Entry } from "./data.ts";
import type { Navigation } from "./navigation.ts";
import type { Summary } from "../cloud-contract/owner.ts";

const typeFields = Object.keys(fieldLabels) as (keyof typeof fieldLabels)[];
const presence = { registered: "登録中", unavailable: "取得不可", missing: "所在要確認" };
const head = { same: "報告時と一致", changed: "報告後に変更あり", otherPlaceChanged: "報告場所と異なる先端", unknown: "未照合" };

function Detail({ entry, close, nav, enabled }: { entry: Entry; close: () => void; nav: Navigation; enabled: boolean }) {
  const tree = nav.page.tree;
  const { r, slot, value: v } = entry;
  const t = r.task, c = v.changes;
  return <article className="panel detail inspector" id={"detail-" + entry.key}>
    <div className="inspector-top">
      <div className="inspector-head"><span><ProjectMark project={{ name: entry.group ?? "共有" }} />
        {entry.group}　/　{entry.pc.name}</span>
        <button aria-label="一覧へ戻る" title="一覧へ戻る" className="icon" onClick={close}><X /></button>
      </div>
      <div className="inspector-switch" role="group" aria-label="作業場所の表示">
        <button aria-pressed={!tree} onClick={() => tree && nav.go({ tree: false }, true)}><FileText />詳細</button>
        <button aria-pressed={tree} onClick={() => !tree && nav.go({ tree: true })}><GitGraph />Git ツリー</button>
      </div>
    </div>
    <h2>{v.title}</h2>
    <div className="tags"><span>{v.git === "bare" ? "管理元" : v.main ? "メイン" : "追加"}</span><code>{v.branch}</code></div>
    <small>{entry.status}{!entry.local && " · 最終受信 " + format(entry.received)}</small>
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
    <dl className="fields">{typeFields.filter(k => k !== "title" || !r.text?.title).map(k => <div key={k}><dt>{fieldLabels[k]}</dt>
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

const all = { pc: "", product: "", stage: "", activity: "", result: "", git: "", kind: "すべて", query: "",
  order: orders[0] as string, target: "", change: "", scope: "すべて" };
const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
const included = (e: Entry) => ["same", "included", "mapped"].includes(e.value.git);
function changes(e: Entry) {
  const c = e.value.changes;
  return !c ? "取得不可" : c.conflicts ? "競合" : c.tracked + c.untracked ? "変更あり" : "変更なし";
}

export function useFilters(rows: Entry[]) {
  const [f, edit] = useState(all);
  const terms = normalize(f.query).trim().split(/\s+/);
  const filtered = rows.filter(e => {
    const { value: v, r } = e;
    const active = v.activity;
    const text = normalize([e.group, e.pc.name, v.title, ...Object.values(r.text ?? {}), v.reason,
      stages[v.stage], results[v.verification], gitLabels[v.git], presence[r.presence], r.task && products[r.task.source],
      ...active.flatMap(a => [products[a.source], states[a.state], a.awaitingReply && "回答待ち"])].filter(Boolean).join(" "));
    return (!f.pc || e.pc.deviceId === f.pc) &&
      (f.kind === "すべて" || v.git !== "bare" && v.main === (f.kind === "メインのみ")) &&
      (!f.product || r.task?.source === f.product || active.some(a => a.source === f.product)) &&
      (!f.stage || v.stage === f.stage) && (!f.result || v.verification === f.result) && (!f.git || v.git === f.git) &&
      (!f.activity || active.some(a => a.state === f.activity || f.activity === "awaiting_answer" && a.awaitingReply)) &&
      (!f.target || r.text?.target === f.target) &&
      (!f.change || changes(e) === f.change || f.change === "変更あり" && changes(e) === "競合") &&
      terms.every(q => text.includes(q));
  });
  return { f, edit, filtered };
}

export function Work({ data, history, rows, nav, group, reset, now, offline, motion, filters }: {
  history: boolean; data: Summary; rows: Entry[]; nav: Navigation; group: string; reset: () => void; now: number;
  offline: boolean; motion: ReturnType<typeof useMotion>; filters: ReturnType<typeof useFilters>;
}) {
  const { f, edit, filtered } = filters;
  const [expanded, expand] = useState(false);
  const extra = [f.product, f.activity, f.stage, f.result, f.git, f.target, f.change].filter(Boolean).length;
  const { page: { selected }, go, closeWork: close } = nav;
  const pool = group ? filtered.filter(e => e.slot.groupId === group) : filtered;
  const disconnected = data.devices.filter(d => Object.keys(d.slots).length && connection(d.lastSeen, now) === "offline").length;
  const metrics = [
    { name: "すべて", Icon: LayoutGrid, test: () => true },
    { name: "要確認", Icon: TriangleAlert, test: (e: Entry) => e.review },
    { name: "稼働中", Icon: Activity, test: (e: Entry) => e.running },
    { name: "取り込み待ち", Icon: GitMerge, test: (e: Entry) => e.value.stage === "awaiting_merge" && !included(e) },
    { name: "履歴内", Icon: CheckCircle2, test: included },
    { name: "通信途絶", Icon: Monitor, test: (e: Entry) => e.status === "通信途絶" },
  ];
  const match = pool.filter(metrics.find(m => m.name === f.scope)!.test)
    .sort((a, b) => (f.order === orders[0] ? Number(b.fresh) - Number(a.fresh) : 0) || compare(a.value, b.value, f.order));
  const detail = rows.find(e => e.key === selected);
  const visible = match.some(e => e.key === selected);
  const previous = useRef({ f, group });
  const first = useRef(true);
  useLayoutEffect(() => {
    const manual = f !== previous.current.f || group !== previous.current.group;
    previous.current = { f, group };
    if (nav.page.tab !== "作業") return;
    const wide = wideScreen.matches();
    const next = pick(selected || (first.current ? undefined : null), visible, match[0]?.key, manual, wide);
    first.current = false;
    if (next && next !== selected) go({ selected: next }, true);
    else if (manual && selected && !visible) go({ selected: "", tree: false }, true);
  }, [f, group, nav.page.tab]);
  function select(key: keyof typeof all, label: string, list: string[][]) {
    return <select aria-label={label} value={f[key]} onChange={e => edit({ ...f, [key]: e.target.value })}>
      {key !== "order" && <option value="">{label}</option>}
      {list.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
    </select>;
  }
  const targets = [...new Set(rows.flatMap(e => e.r.text?.target ? [e.r.text.target] : []))];
  return <>
    <div className="metrics current" role="group" aria-label="分類">
      {metrics.map(({ name, Icon, test }, index) => <Metric key={name} label={name} Icon={Icon} index={index}
        count={offline && [1, 2, 5].includes(index) ? "—" : index === 5 ? disconnected : pool.filter(test).length}
        selected={f.scope === name} choose={() => edit({ ...f, scope: name })} />)}
    </div>
    <div className={"work content" + (selected ? " showing selected" : "")}>
      <section className="panel list">
        <div className="controls">
          <div className="search"><Search /><input type="search" aria-label="検索" placeholder="共有された項目を検索"
            value={f.query} onChange={e => edit({ ...f, query: e.target.value })} /></div>
          {select("pc", "すべての PC", data.devices.map(d => [d.deviceId, d.name]))}
          {select("order", "並び順", orders.map(s => [s, s]))}
          <button className="tag" aria-expanded={expanded} aria-controls="extra" onClick={() => expand(!expanded)}>
            <SlidersHorizontal />{expanded ? "詳細条件を閉じる" : "詳細条件を開く"}{extra > 0 && "（" + extra + "）"}
          </button>
        </div>
        <div className="controls" id="extra" hidden={!expanded}>
          {select("product", "製品・報告者", Object.entries(products))}
          {select("activity", "稼働", Object.entries(states))}
          {select("stage", "作業段階", Object.entries(stages))}
          {select("result", "検証", Object.entries(results))}
          {select("git", "Git 判定", Object.entries(gitLabels))}
          {select("change", "変更の有無", ["変更あり", "変更なし", "競合", "取得不可"].map(s => [s,s]))}
          {select("target", "比較先", targets.map(s => [s,s]))}
        </div>
        <ListInfo count={match.length} total={pool.length} selected={f.kind} choose={kind => edit({ ...f, kind })} motion={motion} />
        <Labels />
        <div className="rows" aria-label="作業場所の一覧">
          {match.map(e => {
            const { value: v, r } = e;
            const c = v.changes;
            return <ListRow shared key={e.key} id={"row-" + e.key} value={v} project={e.group ?? "共有"}
              caption={<><Monitor />{e.pc.name}{e.local ? " · この PC" : " · " + format(e.received)}</>} selected={e.key === selected}
              choose={() => go({ selected: e.key, tree: false }, !!selected)}>
              <span className="activity badges">
                {!e.fresh && <small className="warning">{e.status} · 前回の状態 {format(e.received)}</small>}
                {v.activity.map((a, i) => <span key={i} className={"activity-item" + (e.fresh && live(a) ? " live" : "")}>
                  <span>{products[a.source]}</span>
                  <SessionState state={a.state} archived={!e.fresh} />
                  {a.awaitingReply && <SessionState state="awaiting_answer" archived={!e.fresh} />}
                  {a.count > 1 && "×" + a.count}
                </span>)}
                <span className={"stage " + v.stage}>{stages[v.stage]}</span>
                <small>検証 {results[v.verification]}</small>
              </span>
              <span className="comparison">
                <GitResult status={v.git} ahead={e.detail?.ahead ?? undefined} />
                {r.text?.target && <small>→ <code>{r.text.target}</code></small>}
                <small>{presence[r.presence]}</small>
              </span>
              <span className="change">
                <span className={changes(e) === "変更なし" ? "" : "warning"}>{changes(e)}{c && (c.tracked + c.untracked > 0) &&
                  " " + (c.conflicts || c.tracked + c.untracked) + "件"}</span>
                {c && <small>追跡 {c.tracked} ・ 未追跡 {c.untracked}</small>}
              </span>
            </ListRow>;
          })}
        </div>
        {!match.length && <div className="empty"><h2>{!data.devices.length ? "まだ PC が登録されていません" : "該当する作業はありません"}</h2>
          {!data.devices.length && <p>「この PC」から開発 PC を接続して、共有するプロジェクトを選びます。</p>}</div>}
        <div className="list-footer"><small>通信途絶は全 PC の台数です。</small>
          <button className="link" onClick={() => { edit(all); reset(); }}>絞り込みを解除</button></div>
      </section>
      {selected && <aside aria-label="作業場所の詳細">{detail ? <>
        {!visible && <p className="notice" role="status">現在は絞り込み対象外</p>}
        <Detail nav={nav} enabled={history} key={selected} entry={detail} close={close} /></> :
        <article className="panel empty"><button className="secondary" onClick={close}>一覧へ戻る</button>
          <p>この作業場所は現在の共有一覧にありません。</p></article>}</aside>}
    </div>
  </>;
}
