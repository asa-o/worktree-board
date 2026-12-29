import { useState } from "react";
import { ArrowLeft, ChevronRight, House, GitBranch } from "lucide-react";
import { labels, reasons } from "../git/labels.ts";
import { stages, states, products, results } from "../ui/view.ts";
import { fieldLabels } from "../cloud-contract/labels.ts";
import { ago, attention, format, type Entry } from "./data.ts";
import type { Summary } from "../cloud-contract/owner.ts";

const typeFields = Object.keys(fieldLabels) as (keyof typeof fieldLabels)[];
const git = { ...labels, reference: "基準ブランチ", bare: "bare 管理元" };
const presence = { registered: "登録中", unavailable: "取得不可", missing: "所在要確認" };
const head = { same: "報告時と一致", changed: "報告後に変更あり", otherPlaceChanged: "報告場所と異なる先端", unknown: "未照合" };
const title = ({ r }: Entry) => r.text?.title || "作業場所 " + r.placeId.slice(0, 8);

function Detail({ entry, close }: { entry: Entry; close: () => void }) {
  const { r, slot } = entry;
  const t = r.task, c = r.git.changes;
  return <article className="detail">
    <button className="plain" onClick={close}><ArrowLeft />一覧へ戻る</button>
    <small>{entry.group}　/　{entry.pc.name}　·　{r.main ? "メイン" : "追加"}</small>
    <h2>{title(entry)}</h2>
    <p>{entry.status}　{format(entry.received)}</p>
    <h3>稼働と報告</h3>
    {!r.activity.length && <p>稼働の記録なし</p>}
    {r.activity.map((a, i) => <div key={i}>
      {products[a.source]} · {a.child ? "子" : "親"} · {states[a.state]} × {a.count}<small>{format(a.at)}</small>
    </div>)}
    {r.missingReport && <b>今回の報告なし</b>}
    {r.stalled && <b>長期停滞</b>}
    {t ? <div><b>{stages[t.stage]}</b> · 検証 {results[t.verification]}
      <small>{products[t.source]} · 版 {t.revision} · {format(t.reportedAt)}</small></div> : <p>未報告</p>}
    <p>競合 {r.issues.conflicts}　保留 {r.issues.pending}　先端不一致 {r.issues.outdated}</p>
    <dl>{typeFields.filter(k => k !== "title" || !r.text?.title).map(k => <div key={k}><dt>{fieldLabels[k]}</dt>
      <dd>{r.text?.[k] ?? (slot.fields.includes(k) ? "記録なし・除外" : "共有対象外")}</dd></div>)}</dl>
    <h3>Git と所在</h3>
    <p>{git[r.git.state]} · {reasons[r.git.reason]}<br />{head[r.git.headCheck]} · {presence[r.presence]}</p>
    <p>{c ? "追跡 " + c.tracked + "　ステージ " + c.staged + "　未ステージ " + c.unstaged +
      "　未追跡 " + c.untracked + "　競合 " + c.conflicts + "　改名 " + c.renamed : "変更件数は取得不可"}</p>
    <small>Git 観測　{format(r.observedAt)}</small>
  </article>;
}

const pairs = (values: Record<string, string>) => Object.entries(values);
export function Work({ data, rows, selected, choose, scope, filter, now }: {
  data: Summary; rows: Entry[]; selected: string; choose: (key: string) => void;
  scope: string; filter: (scope: string) => void; now: number;
}) {
  const [pc, device] = useState(""), [group, project] = useState("");
  const [product, report] = useState(""), [stage, phase] = useState("");
  const match = rows.filter(e => (!pc || e.pc.deviceId === pc) && (!group || e.slot.groupId === group) &&
    (!product || e.r.task?.source === product || e.r.activity.some(a => a.source === product)) &&
    (!stage || (e.r.task?.stage ?? "unreported") === stage) &&
    (scope === "すべて" || (scope === "要確認" ? e.review : scope === "稼働中" ? e.running : e.status === "通信途絶")));
  const detail = rows.find(e => e.key === selected);
  function select(label: string, value: string, set: (s: string) => void, list: string[][]) {
    return <select aria-label={label} value={value} onChange={e => set(e.target.value)}>
      <option value="">{label}</option>
      {list.map(([id, name]) => <option value={id} key={id}>{name}</option>)}
    </select>;
  }
  return <div className={"work" + (detail ? " showing" : "")}>
    <section>
      <div className="filters">
        {select("すべての PC", pc, device, data.devices.map(d => [d.deviceId, d.name]))}
        {select("プロジェクト", group, project, data.groups.map(g => [g.groupId, g.name]))}
        {select("製品・報告者", product, report, pairs(products))}
        {select("作業段階", stage, phase, pairs(stages))}
      </div>
      <div className="line heading"><h2>{scope} <small>{match.length} 件</small></h2>
        <button className="plain" onClick={() => { device(""); project(""); report(""); phase(""); filter("すべて"); }}>絞り込みを解除</button></div>
      {!match.length && <article>{!data.devices.length ? "「接続と設定」で最初の PC を登録してください。" : "該当する作業はありません。"}</article>}
      {match.map(e => <button className={"work-row" + (e.key === selected ? " selected" : "")} key={e.key}
        aria-current={e.key === selected} onClick={() => choose(e.key)}>
        <span className="line"><small>{e.r.main ? <House /> : <GitBranch />} {e.group}　/　{e.pc.name}</small>
          <small title={format(e.received)}>{ago(e.received, now)}</small></span>
        <strong>{title(e)} <ChevronRight /></strong>
        <span className="badges">
          {!e.fresh && <span>{e.status}</span>}
          {e.r.attention && <span className="warn">{!e.fresh && "前回 · "}{attention[e.r.attention]}</span>}
          {e.running && <span className="live">稼働中</span>}
          {e.r.attention !== e.r.task?.stage && <span>{stages[e.r.task?.stage ?? "unreported"]}</span>}
          <span>検証 {results[e.r.task?.verification ?? "unreported"]}</span>
          <span>{git[e.r.git.state]}</span><span>{presence[e.r.presence]}</span>
        </span>
        {(e.r.text?.branch || e.r.text?.next) && <small>{[e.r.text.branch, e.r.text.next].filter(Boolean).join(" · ")}</small>}
      </button>)}
    </section>
    <aside>{detail ? <Detail entry={detail} close={() => choose("")} /> :
      <article><h3>作業の詳細</h3><p>{selected ? "この作業場所は現在の共有一覧にありません。" :
        "一覧から作業を選ぶと、報告の内容と Git の観測結果を確認できます。"}</p></article>}</aside>
  </div>;
}
