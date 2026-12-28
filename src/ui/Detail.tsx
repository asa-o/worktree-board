import { useState } from "react";
import { Check, CheckCircle2, CircleDashed, Copy, GitBranch, GitCommitHorizontal, RefreshCw, X } from "lucide-react";
import type { Detail, Project, Recheck, Snapshot } from "../board/model.ts";
import type { Integration } from "../git/model.ts";
import { labels, reasons } from "../git/labels.ts";
import { api, type Save } from "./api.ts";
import { Override } from "./Settings.tsx";
import { attention, branchName, changeText, included, stamp, subject } from "./view.ts";

export function ProjectMark({ project }: { project: Project }) {
  const color = project.name.codePointAt(0)! % 5;
  return <span className={"mark color" + color} aria-hidden="true">{[...project.name][0]?.toUpperCase()}</span>;
}

export function Result({ value }: { value: Snapshot }) {
  const status = value.integration.state;
  const Icon = included(value) ? CheckCircle2 : status === "outside" ? GitBranch : CircleDashed;
  return <span className={"result " + status}><Icon />{labels[status]}
    {status === "outside" && value.integration.ahead !== undefined && " " + value.integration.ahead + "件"}</span>;
}

function CopyValue({ value, short = true }: { value: string; short?: boolean }) {
  const [result, setResult] = useState("");
  async function copy() {
    try { await navigator.clipboard.writeText(value); setResult("コピーしました"); }
    catch { setResult("コピーできませんでした"); }
    setTimeout(() => setResult(""), 1800);
  }
  return <span className="copy">
    <code title={value}>{short ? value.slice(0, 12) : value}</code>
    <button type="button" aria-label={"コピー " + value} title="全文をコピー" onClick={copy}>{result ? <Check /> : <Copy />}</button>
    {result && <small role="status">{result}</small>}
  </span>;
}

function Evidence({ integration: git }: { integration: Integration }) {
  return <>
    <dt>判定根拠</dt><dd>{reasons[git.reason]}{git.matchedPatches ? "（" + git.matchedPatches + "件）" : ""}</dd>
    {git.firstIncluded && <><dt>履歴の初出</dt><dd><CopyValue value={git.firstIncluded} /></dd></>}
    {git.mapped && <><dt>対応先</dt><dd><CopyValue value={git.mapped} /></dd></>}
    {git.ahead !== undefined && <><dt>差分</dt><dd>独自 {git.ahead}件 ・ 遅れ {git.behind}件</dd></>}
  </>;
}

function Recompare({ id }: { id: string }) {
  const [result, setResult] = useState<Recheck>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function check() {
    setBusy(true);
    setResult(undefined);
    setError("");
    try { setResult(await api<Recheck>("worktrees/" + id + "/recheck", {})); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <section>
    <button className="secondary" disabled={busy} onClick={check}><RefreshCw />{busy ? "再照合中…" : "現在の比較先と再照合"}</button>
    {result && <>
      <h3>再照合 ・ {labels[result.integration.state]}</h3>
      <p>{stamp(result.observedAt)}</p>
      <dl><dt>比較先</dt><dd>{result.target} {result.targetHead && <CopyValue value={result.targetHead} />}</dd>
        <Evidence integration={result.integration} /></dl>
    </>}
    {error && <p className="warning" role="alert">{error}</p>}
  </section>;
}

const presence = { registered: "登録中", missing: "所在要確認", unavailable: "取得不可", ended: "登録終了" };

function Timeline({ events }: { events: Snapshot[] }) {
  return <section>
    <h3>Git の観測履歴</h3>
    <ol className="timeline">
      {events.map((event, index) => <li key={index}>
        <GitCommitHorizontal />
        <small>{stamp(event.observedAt)}</small>
        <p>{presence[event.presence]}{event.locked && " ・ ロック中"}</p>
        {event.presence === "registered" && <>
          <p><code>{event.branch ?? "ブランチなし"} {event.head?.slice(0, 12)}</code> → {event.target ?? "未設定"}</p>
          <p>{labels[event.integration.state]} ・ {changeText(event)}</p>
        </>}
      </li>)}
    </ol>
  </section>;
}

function note(state: Integration["state"]) {
  switch (state) {
    case "mapped": return "旧IDの対応表で確認しました。旧履歴の再利用には注意してください。";
    case "outside": return "同じコミットは比較先にありません。別の履歴で変更が反映されている可能性があります。";
    case "candidate": return "変更の一致は候補です。取り込みや作業完了を示すものではありません。";
    case "included": return "取り消しがあっても履歴に残ります。現在の機能の有効性は未確認です。";
    case "same": return "先端が一致しています。作業の完了や検証の結果は未報告です。";
    default: return "比較先と取得状況を確認して再取得してください。";
  }
}

export function Inspector({ detail, project, outside, busy, save }: {
  detail: Detail; project: Project; outside: string; busy: boolean; save: Save;
}) {
  const { row } = detail;
  const { snapshot: s, archived } = row;
  const c = s.changes;
  const reason = attention(s);
  return <>
    {outside && <p className="notice">選択した作業場所は「{outside}」の表示条件から外れています。</p>}
    <small>先端の件名</small>
    <h2>{subject(s)}</h2>
    <div className="tags">
      <span>{archived === "stopped" ? "監視停止" : archived ? "登録終了" : presence[s.presence]}</span>
      {s.main && <span>メイン</span>}{s.locked && <span>ロック中</span>}
      {s.reachable === false && <span>ローカルの枝・タグから到達不可</span>}
    </div>
    {row.endedAt && <p>登録終了　{stamp(row.endedAt)}</p>}
    {archived && <p className="notice">以下は監視中の最終確認時点の記録です。</p>}
    {s.presence !== "registered" && <p className="warning">現在値は取得できません。場所・先端・比較先は登録記録です。</p>}
    <section className={"summary" + (reason ? " attention" : "")}>
      <h3><Result value={s} />{reason && <span>{reason}</span>}</h3>
      <p>{note(s.integration.state)}</p>
    </section>
    <section>
      <h3>取り込み状況</h3>
      <dl>
        <dt>ブランチ</dt><dd><code>{branchName(s)}</code></dd>
        <dt>先端</dt><dd>{s.head ? <CopyValue value={s.head} /> : "なし"}</dd>
        <dt>比較先</dt><dd><code>{s.target ?? "未設定"}</code> {s.targetHead && <CopyValue value={s.targetHead} />}</dd>
        <Evidence integration={s.integration} />
        <dt>追跡参照</dt><dd>{s.target ? <><code>origin/{s.target}</code> {s.originHead ? <CopyValue value={s.originHead} /> : "未取得"}</> : "未設定"}</dd>
      </dl>
      {s.base && <>
        <h3>本流への取り込み</h3>
        <dl><dt>既定の枝</dt><dd><code>{s.base.target}</code> {s.base.targetHead && <CopyValue value={s.base.targetHead} />}</dd>
          <dt>判定</dt><dd>{labels[s.base.integration.state]}</dd><Evidence integration={s.base.integration} /></dl>
      </>}
      {!archived && project.monitoring && s.worktreeId && !s.bare && <Override project={project} id={s.worktreeId} busy={busy} save={save} />}
    </section>
    {archived === "ended" && s.target && s.head && project.monitoring && <Recompare id={row.id} />}
    <section>
      <h3>未コミット変更<span className={c && !c.tracked && !c.untracked ? "muted" : "warning"}>{changeText(s)}</span></h3>
      {c && <dl>
        <dt>追跡中</dt><dd>{c.tracked}件（ステージ済み {c.staged} ・ 未ステージ {c.unstaged}）</dd>
        <dt>未追跡</dt><dd>{c.untracked}項目</dd>
        <dt>内訳</dt><dd>競合 {c.conflicts}件 ・ 改名 {c.renamed}件</dd>
      </dl>}
      {s.issues.length > 0 && <p className="warning">{s.issues.map(i => reasons[i]).join("、")}</p>}
    </section>
    <section>
      <h3>作業場所</h3>
      <dl>
        <dt>パス</dt><dd><CopyValue value={s.path} short={false} /></dd>
        <dt>場所ID</dt><dd>{s.worktreeId ? <CopyValue value={s.worktreeId} /> : "未照合"}</dd>
        <dt>最終観測</dt><dd>{stamp(s.observedAt)}</dd>
        {s.lastSeen && s.lastSeen !== s.observedAt && <><dt>最終確認</dt><dd>{stamp(s.lastSeen)}</dd></>}
        {s.committedAt && <><dt>コミット</dt><dd>{stamp(s.committedAt)}</dd></>}
      </dl>
    </section>
    <section>
      <h3>担当と進捗</h3>
      <dl><dt>担当・稼働</dt><dd>担当不明 ・ 未接続</dd>
        <dt>作業段階</dt><dd>未報告</dd><dt>次の作業</dt><dd>未報告</dd><dt>検証結果</dt><dd>未報告</dd></dl>
    </section>
    <Timeline events={detail.events} />
  </>;
}

export function InspectorHead({ project, close }: { project: Project | undefined; close: () => void }) {
  return <header className="inspector-head">
    {project && <span><ProjectMark project={project} />{project.name}</span>}
    <button className="icon" aria-label="詳細を閉じる" onClick={close}><X /></button>
  </header>;
}
