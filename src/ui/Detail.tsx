import { ProjectMark } from "../board-view/List.tsx";
export { ProjectMark };
import { Changes, GitResult } from "../board-view/Reading.tsx";
export { MainBadge } from "../board-view/Reading.tsx";
import { MainBadge } from "../board-view/Reading.tsx";
import { useState, type ReactNode } from "react";
import { Archive, ArchiveRestore, FileText, GitBranch, GitCommitHorizontal, GitGraph, RefreshCw, X } from "lucide-react";
import { CopyValue } from "./CopyValue.tsx";
import { cleanupBlocker } from "../board/cleanup.ts";
import type { BoardRow, Detail, Project, Recheck, Snapshot } from "../board/model.ts";
import type { Integration } from "../git/model.ts";
import { labels, reasons } from "../git/labels.ts";
type ArchivePlace = (row: BoardRow, action: "archive" | "restore") => Promise<void>;
import { Override, type ProjectActions } from "./Projects.tsx";
import { ActivityHistory, Sessions } from "./Activity.tsx";
import { Progress, ProgressHistory, type ProgressActions } from "./Progress.tsx";
import {
  activitySource, attention, branchName, changeText, comparisonLabel, comparisonState, isMain, isTargetBranch, latest, stamp, title, titleLabel, trackingText,
} from "./view.ts";

export function Result({ value }: { value: Snapshot }) {
  return <GitResult status={comparisonState(value)} ahead={value.integration.ahead} />;
}

function Evidence({ integration: git }: { integration: Integration }) {
  return <>
    <dt>判定根拠</dt><dd>{reasons[git.reason]}{git.matchedPatches ? "（" + git.matchedPatches + "件）" : ""}</dd>
    {git.firstIncluded && <><dt>履歴の初出</dt><dd><CopyValue value={git.firstIncluded} /></dd></>}
    {git.mapped && <><dt>対応先</dt><dd><CopyValue value={git.mapped} /></dd></>}
    {git.ahead !== undefined && <><dt>差分</dt><dd>独自 {git.ahead}件 ・ 遅れ {git.behind}件</dd></>}
  </>;
}

function Recompare({ row, recheck }: { row: BoardRow; recheck: ProjectActions["recheck"] }) {
  const [result, setResult] = useState<Recheck>();
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  async function check() {
    setBusy(true);
    setResult(undefined);
    setError("");
    try { setResult(await recheck(row)); }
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

function PlaceNotice({ row, save, moved }: { row: BoardRow; save: ArchivePlace | undefined; moved: (() => void) | undefined }) {
  const { archived, snapshot: s } = row;
  const action = save && row.archiveAction;
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function change() {
    if (!save || !moved || !action) return;
    setSaving(true);
    setError("");
    try {
      await save(row, action);
      moved();
    } catch (e) { setError((e as Error).message); }
    finally { setSaving(false); }
  }
  if (!archived && s.presence === "registered") return null;
  if (archived === "task") return <p className="notice">{row.alsoCurrent ?
    "この作業はワークツリーの一覧にも表示されています。" : "保管時点の作業と Git の記録です。"}</p>;
  return <div className="notice place-notice">
    {s.lastSeen ? <>
      <p>{archived ? "Git の情報は最終確認時点の記録です。" : "現在の状態は取得できません。件名・先端・比較先は最終確認時点の記録です。"}</p>
      <p>最終確認　{stamp(s.lastSeen)}</p>
    </> : <p>作業場所を確認できません。Git の登録情報を表示しています。</p>}
    {action === "archive" && <p>履歴へ移しても Git やファイルは変わりません。</p>}
    {action && <button className="secondary" disabled={saving} onClick={change}>
      {action === "archive" ? <><Archive />履歴へ移す</> : <><ArchiveRestore />一覧に戻す</>}
    </button>}
    {error && <p role="alert" className="warning">{error}</p>}
  </div>;
}

function Timeline({ events }: { events: Snapshot[] }) {
  return <section>
    <h3>Git の観測履歴</h3>
    <ol className="timeline">
      {events.map((event, index) => <li key={index}>
        <GitCommitHorizontal />
        <small>{stamp(event.observedAt)}</small>
        <p>{presence[event.presence]}{event.locked && " ・ ロック中"}</p>
        {event.presence === "registered" && <>
          <p><code>{branchName(event)} {event.head?.slice(0, 12)}</code>
            {!isTargetBranch(event) && !event.bare && " → " + (event.target ?? "未設定")}</p>
          {!event.bare && <p>{comparisonLabel(event)} ・ {changeText(event)}</p>}
        </>}
      </li>)}
    </ol>
  </section>;
}

function note(s: Snapshot) {
  switch (comparisonState(s)) {
    case "reference": return "このブランチが比較先です。「履歴内」の件数には含めません。";
    case "mapped": return "旧IDの対応表で確認しました。旧履歴の再利用には注意してください。";
    case "outside": return "同じコミットは比較先にありません。別の履歴で変更が反映されている可能性があります。";
    case "candidate": return "変更の一致は候補です。取り込みや作業完了を示すものではありません。";
    case "included": return "変更を元に戻した後も、コミットは Git の履歴に残ります。現在の機能の有効性は未確認です。";
    case "same": return "作業場所と比較先の先端が一致しています。";
    default: return s.integration.reason === "unborn" ? "最初のコミットができると、先端を確認できます。" :
      "比較先と取得状況を確認して再取得してください。";
  }
}

function GitStatus({ row, project, busy, actions }: {
  row: BoardRow; project: Project; busy: boolean; actions: ProjectActions;
}) {
  const { snapshot: s, archived } = row;
  const c = s.changes;
  const reason = attention(s);
  const self = isTargetBranch(s);
  return <>
    <section className={"summary" + (reason ? " attention" : self ? " reference" : "")}>
      <h3><Result value={s} />{reason && <span>{reason}</span>}</h3>
      <p>{note(s)}</p>
    </section>
    <section>
      <h3>{self ? "ブランチの先端" : "取り込み状況"}</h3>
      <dl>
        <dt>ブランチ</dt><dd><code>{branchName(s)}</code></dd>
        <dt>先端</dt><dd>{s.head ? <CopyValue value={s.head} /> : "なし"}</dd>
        {row.progress?.task && <><dt>先端の件名</dt><dd>{s.subject ?? "件名なし"}</dd></>}
        {s.committedAt && <><dt>コミット</dt><dd>{stamp(s.committedAt)}</dd></>}
        {!self && <>
          <dt>比較先</dt><dd><code>{s.target ?? "未設定"}</code> {s.targetHead && <CopyValue value={s.targetHead} />}</dd>
          <Evidence integration={s.integration} />
        </>}
        {s.tracking ? <>
          <dt>リモート</dt><dd className="tracking">
            <code>{s.tracking.name}</code> {s.tracking.head && <CopyValue value={s.tracking.head} />}
            <p><b>{trackingText(s.tracking)}</b></p>
            <p>最後に取得した追跡参照との比較です。「再取得」ではリモートに接続しません。</p>
          </dd>
        </> : s.tracking === undefined && <><dt>追跡参照</dt><dd>{s.target ? <>
          <code>origin/{s.target}</code> {s.originHead ? <CopyValue value={s.originHead} /> : "未取得"}
          {comparisonState(s) === "reference" && s.originHead &&
            <p>{s.head === s.originHead ? "手元の追跡参照と先端が一致しています。" : "手元の追跡参照と先端が異なります。"}</p>}
        </> : "未設定"}</dd></>}
      </dl>
      {s.base && s.branch !== s.base.target && <>
        <h3>本流への取り込み</h3>
        <dl><dt>既定の枝</dt><dd><code>{s.base.target}</code> {s.base.targetHead && <CopyValue value={s.base.targetHead} />}</dd>
          <dt>判定</dt><dd>{labels[s.base.integration.state]}</dd><Evidence integration={s.base.integration} /></dl>
      </>}
      {!archived && s.presence === "registered" && project.monitoring && s.worktreeId &&
        <Override project={project} row={row} busy={busy} save={actions.override} />}
    </section>
    {(archived === "ended" || archived === "manual") && s.target && s.head && project.monitoring && <Recompare row={row} recheck={actions.recheck} />}
    <section>
      <h3>未コミット変更<span className={c && !c.tracked && !c.untracked ? "muted" : "warning"}>{changeText(s)}</span></h3>
      <Changes value={c} />
    </section>
  </>;
}

export function Inspector({ detail, project, busy, actions, progress, save, resumed, review, moved }: {
  detail: Detail; project: Project; busy: boolean; actions: ProjectActions;
  progress: ProgressActions; save?: ArchivePlace; resumed: (id: string) => void; review?: (() => void) | undefined; moved?: () => void;
}) {
  const { row } = detail;
  const { snapshot: s, archived } = row;
  const at = latest(row);
  const blocked = detail.historyActions ? detail.historyActions.cleanupBlocked : cleanupBlocker(row, project);
  return <>
    {!s.bare && <small>{titleLabel(row)}</small>}
    <h2>{title(row)}</h2>
    <div className="tags">
      <span>{archived === "stopped" ? "監視停止" : archived === "task" ? "作業履歴" :
        archived === "manual" ? "保管済み" : archived ? "登録終了" : presence[s.presence]}</span>
      {isMain(s) && <MainBadge />}{s.locked && <span>ロック中</span>}
      {s.reachable === false && <span>ローカルの枝・タグから到達不可</span>}
    </div>
    {row.endedAt && <p>{row.alsoCurrent ? "記録　" : archived === "ended" ? "登録終了　" : "保管　"}{stamp(row.endedAt)}</p>}
    <PlaceNotice row={row} save={save} moved={moved} />
    {s.bare ? <p>作業ファイルを持たない Git リポジトリです。</p> : <>
      <Progress detail={detail} actions={progress} resumed={resumed} />
      {archived !== "task" && <Sessions row={row} save={progress.question} />}
      <GitStatus row={row} project={project} actions={actions} busy={busy} />
    </>}
    {s.issues.length > 0 && <p className="warning">{s.issues.map(i => reasons[i]).join("、")}</p>}
    <section>
      <h3>作業場所</h3>
      <dl>
        <dt>パス</dt><dd><CopyValue value={s.path} short={false} /></dd>
        <dt>場所ID</dt><dd>{s.worktreeId ? <CopyValue value={s.worktreeId} /> : "未照合"}</dd>
        {archived ? <>
          <dt>最終観測</dt><dd>{stamp(s.observedAt)}</dd>
          {s.lastSeen && s.lastSeen !== s.observedAt && <><dt>最終確認</dt><dd>{stamp(s.lastSeen)}</dd></>}
        </> : <>
          <dt>最終活動</dt><dd>{at ? <>{stamp(at)}<br />{activitySource(row, at)}</> : "不明"}</dd>
        </>}
      </dl>
      {review && detail.residual && project.monitoring && <>
        <p className="warning">Git 登録は終了していますが、フォルダが残っています。</p>
        <button className="cleanup-open" onClick={review}>残ったフォルダを確認</button>
      </>}
      {review && ((!archived && s.presence === "registered") || detail.historyActions) && !s.main && !s.bare && project.monitoring && <>
        <button className="cleanup-open" disabled={!!blocked} onClick={review}>ワークツリーを削除</button>
        <p className="muted">{blocked ?? (archived ? "現在の作業フォルダを確認します。保管した記録は残ります。" :
          "次の画面で対象フォルダと容量を確認できます。")}</p>
      </>}
    </section>
    <ProgressHistory detail={detail} />
    <ActivityHistory records={detail.activity} />
    <Timeline events={detail.events} />
  </>;
}

export function InspectorHead({ project, close, tree, switchView, memos }: {
  memos: ReactNode;
  project: Project | undefined; close: () => void; tree: boolean; switchView: ((tree: boolean) => void) | undefined;
}) {
  return <header className="inspector-top">
    <div className="inspector-head">
      {project && <span><ProjectMark project={project} />{project.name}</span>}
        {memos}
        <button className="icon" aria-label="詳細を閉じる" onClick={close}><X /></button>
    </div>
    {switchView && <div className="inspector-switch" role="group" aria-label="作業場所の表示"
      onClick={event => event.currentTarget.closest("aside, dialog")?.scrollTo(0, 0)}>
      <button aria-pressed={!tree} onClick={() => switchView(false)}><FileText />詳細</button>
      <button aria-pressed={tree} onClick={() => switchView(true)}><GitGraph />Git ツリー</button>
    </div>}
  </header>;
}
