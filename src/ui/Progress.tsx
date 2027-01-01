import { useState, type FormEvent } from "react";
import { ClipboardCheck, GitPullRequestArrow, Undo2 } from "lucide-react";
import type { Detail } from "../board/model.ts";
import type { Content, Reason, ReportRecord, Task } from "../progress/model.ts";
import { Waiting } from "./Activity.tsx";
import { ChatButton } from "./Chat.tsx";
import { CopyValue } from "./CopyValue.tsx";
import { changed, included, products, results, stages, stamp } from "./view.ts";

const reasons: Record<Reason, string> = {
  revision: "報告の競合", occupied: "別の主作業あり", deferred: "関連付け待ち", closed: "終了・保管済み",
  head: "先端が不一致", unavailable: "先端を取得できず", turn: "応答を照合できず",
};

function Verification({ value, prior }: { value: Content; prior: boolean }) {
  const check = value.verification;
  return <>
    <dt>{prior ? "報告時" : "検証"}</dt>
    <dd className={check?.status === "failed" ? "warning" : ""}>{results[check?.status ?? "unreported"]}
      {check?.checked && " ・ " + check.checked}</dd>
    <dt>未確認</dt><dd>{check?.remaining ?? "未報告"}</dd>
  </>;
}

function Report({ report: r, row }: { report: ReportRecord; row: Detail["row"] }) {
  return <>
    <small>{products[r.source]}{r.session && " ・ " + r.session}　{stamp(r.reportedAt)}</small>
    <ChatButton row={row} item={r} />
    <p><b>{r.title}</b> ・ {stages[r.stage]}</p>
    <dl>
      <dt>次の作業</dt><dd>{r.next ?? "未報告"}</dd>
      <Verification value={r} prior />
      <dt>報告先端</dt><dd><code title={r.head}>{r.head.slice(0, 12)}</code></dd>
    </dl>
  </>;
}

export interface ProgressActions {
  correct: (taskId: string, report: object) => Promise<void>;
  link: (taskId: string, decision: object) => Promise<void>;
  question: (place: string, change: { questionId: string; handled: boolean }) => Promise<void>;
  archive: boolean;
}

type Submit = (op: "correct" | "link", taskId: string, input: object) => Promise<void>;

function Edit({ task, head, place, resume, busy, submit, cancel }: {
  task: Task; head: string; place: string; resume: boolean; busy: boolean; submit: Submit; cancel: () => void;
}) {
  // 編集を開始した版と先端を固定し、配信された次の版に上書きしない。
  const [base] = useState({ task, head, place });
  const prior = base.task;
  const check = !resume && prior.head === base.head && prior.worktreeId === place ? prior.verification : undefined;
  function send(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    const field = (key: string) => data.get(key)?.toString().trim() || undefined;
    void submit("correct", prior.taskId, {
      requestId: "req_" + crypto.randomUUID(), worktreeId: base.place, taskId: prior.taskId,
      expectedRevision: prior.revision, head: base.head, ...(resume && { resume: true }),
      title: field("title"), stage: field("stage"), next: field("next"),
      verification: { status: field("status"), checked: field("checked"), remaining: field("remaining") },
    });
  }
  return <form className="report-form" onSubmit={send}>
    <p>版{prior.revision}をもとに記録します。会話や秘密は入力しないでください。</p>
    {task.revision !== prior.revision && <p className="warning">編集中に版が変わりました。送信すると競合として残ります。</p>}
    <label>機能名<input name="title" defaultValue={prior.title} required /></label>
    <label>報告する段階<select name="stage" defaultValue={resume ? "implementing" : prior.stage}>
      {Object.entries(stages).filter(([key]) => resume ? !["done", "cancelled"].includes(key) :
        !prior.closedAt || ["done", "cancelled"].includes(key)).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
    </select></label>
    <label>次の作業・保留理由<textarea name="next" defaultValue={prior.next} /></label>
    <label>検証結果<select name="status" defaultValue={check?.status ?? "unreported"}>
      {Object.entries(results).map(([k,v]) => <option key={k} value={k}>{v}</option>)}
    </select></label>
    <label>確認した範囲<textarea name="checked" defaultValue={check?.checked} /></label>
    <label>未確認の範囲<textarea name="remaining" defaultValue={check?.remaining} /></label>
    <div className="commands">
      <button className="primary" disabled={busy}>{resume ? "再開を記録" : "訂正を保存"}</button>
      <button type="button" className="secondary" onClick={cancel}>取り消す</button>
    </div>
  </form>;
}

export function Progress({ detail, actions, resumed }: { detail: Detail; actions: ProgressActions; resumed: (id: string) => void }) {
  const [edit, setEdit] = useState<"resume" | "correct" | null>(null);
  const [busy, setBusy] = useState(false);
  const [message, setMessage] = useState("");
  const { row, reports, undoArchive } = detail;
  const task = row.progress?.task;
  const { worktreeId, head, presence } = row.snapshot;
  const available = !row.archived && presence === "registered" && head && worktreeId;
  const other = task && worktreeId !== task.worktreeId;
  const stale = task && (task.head !== head || presence !== "registered");
  const pending = reports.filter(r => !r.decision && (r.status === "pending" || r.status === "conflict"));
  const missing = row.sessions.some(s => s.missingReport);
  const submit: Submit = async (op, id, input) => {
    setBusy(true);
    setMessage("");
    try {
      await actions[op](id, input);
      if (row.archived === "task" && worktreeId) resumed(worktreeId);
      setEdit(null);
      setMessage("記録しました。");
    } catch (e) { setMessage((e as Error).message); }
    finally { setBusy(false); }
  };
  function decide(r: ReportRecord, action: "accept" | "attach" | "keep") {
    void submit("link", r.taskId ?? "new", { action, worktreeId, requestId: r.requestId,
      expectedRevision: r.targetRevision, primary: task ? { taskId: task.taskId, revision: task.revision } : null,
      ...(r.requiresResume && !["done", "cancelled"].includes(r.stage) && { resume: true }) });
  }
  return <section className="progress">
    {row.stalledSince && <p className="warning">長期停滞 ・ {stamp(row.stalledSince)} 以降、活動を確認できていません。</p>}
    {missing && <p className="warning">今回の報告なし{task && "。前回の記録を表示しています。"}</p>}
    {!!row.progress?.outdated && <p className="warning">先端を照合できない報告は履歴にのみ保存しました。</p>}
    {task && <>
      <h3><span className={"stage " + task.stage}>{stages[task.stage]}</span><span>{products[task.source]} ・ 版{task.revision}</span></h3>
      <small>{stamp(task.reportedAt)}{task.session && " ・ " + task.session}</small>
      <ChatButton key={task.revision} row={row} item={task} />
      {task.stage === "awaiting_merge" && included(row.snapshot) && <p className="warning">取り込みを確認・完了報告待ち</p>}
      <div className="next"><b>{task.stage === "on_hold" ? "保留理由・次の作業" : "次の作業"}</b>
        <p>{task.next ?? "未報告"}</p></div>
      {other && <p className="warning">別の作業場所からの報告です。</p>}
      {stale && <p className="warning">{other ? "報告先と異なる先端" : head && presence === "registered" ?
        "報告後にコミットあり" : "先端の照合不可"}。現在の版は未確認です。</p>}
      {!!changed(row.snapshot) && <p className="warning">未コミット変更あり。検証範囲を確認してください。</p>}
      <dl>
        <Verification value={task} prior={!!(stale || other)} />
        <dt>報告先端</dt><dd><CopyValue value={task.head} /></dd>
        <dt>作業ID</dt><dd><CopyValue value={task.taskId} /></dd>
      </dl>
    </>}
    {pending.map(r => <div className="candidate-report" key={r.requestId}>
      <h3>{available ? <Waiting label={r.reason ? reasons[r.reason] : "報告の判断待ち"} /> : r.reason && reasons[r.reason]}
        <span>{r.taskId ? "期待版 " + r.expectedRevision :
          r.groupSize && r.groupSize > 1 ? "新規報告 " + r.groupSize + "件のうち最新" : "新規報告"}</span></h3>
      <Report report={r} row={row} />
      {r.taskId && r.taskId !== task?.taskId && <p>対象 <code>{r.taskId}</code> ・ 版{r.targetRevision}</p>}
      {task && task.taskId !== r.taskId && <p>別の作業に切り替えると、現在の作業は履歴に残ります。</p>}
      {head !== r.head && <p>現在の先端とは異なるため採用できません。</p>}
      {available && <div className="commands">
        <button className="secondary" disabled={busy} onClick={() => decide(r, "keep")}>
          {task ? "現在の報告を維持" : "採用しない"}</button>
        {!r.taskId && task && !task.closedAt && <button className="secondary"
          disabled={busy || head !== r.head} onClick={() => decide(r, "attach")}>現在の作業に関連付ける</button>}
        <button className="primary" disabled={busy || head !== r.head} onClick={() => decide(r, "accept")}>
          {!r.taskId ? "新規作業として採用" : r.requiresResume && !["done", "cancelled"].includes(r.stage) ?
            "採用して再開" : "この報告を採用"}</button>
      </div>}
    </div>)}
    {actions.archive && undoArchive && worktreeId && !edit && <div className="undo-archive">
      <p>{!row.archived && <>「{undoArchive.title}」を履歴に移しました。<br /></>}
        段階と検証結果をそのまま戻せます。</p>
      <button className="secondary" disabled={busy} onClick={() => void submit("link", undoArchive.taskId,
        { action: "undoArchive", expectedRevision: undoArchive.revision, worktreeId, historyKey: undoArchive.key })}>
        <Undo2 />履歴への移動を取り消す</button>
    </div>}
    {actions.archive && detail.historyActions?.undoBlocked && <p className="muted">
      履歴への移動を取り消せません。{detail.historyActions.undoBlocked}</p>}
    {task && worktreeId && (available || detail.resumeHead) && (edit ?
      <Edit task={task} head={detail.resumeHead ?? head!} place={worktreeId}
        resume={edit === "resume"} busy={busy} submit={submit} cancel={() => setEdit(null)} /> :
      <div className="commands">
        {available && <button className="secondary" onClick={() => setEdit("correct")}>報告を訂正</button>}
        {(task.closedAt || detail.resumeHead) && <button className="secondary" disabled={busy} onClick={() => setEdit("resume")}>作業を再開</button>}
        {actions.archive && available && <button className="link" disabled={busy} onClick={() => void submit("link", task.taskId,
          { action: "archive", expectedRevision: task.revision, worktreeId })}>履歴へ移す</button>}
      </div>)}
    {available && !task && <details className="override">
      <summary>既存の作業に関連付ける</summary>
      <form onSubmit={event => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        void submit("link", String(data.get("task")), { action: "link", worktreeId, expectedRevision: Number(data.get("revision")) });
      }}>
        <label>作業ID<input name="task" required pattern="task_[A-Za-z0-9_\-]+" /></label>
        <label>現在の版<input name="revision" required type="number" min="1" /></label>
        <button className="secondary" disabled={busy}>関連付ける</button>
      </form>
    </details>}
    {message && <p role="status">{message}</p>}
  </section>;
}

export function ProgressHistory({ detail }: { detail: Detail }) {
  const { reports, links } = detail;
  if (!reports.length && !links.length) return null;
  return <section className="report-history">
    <h3>報告と引き継ぎ<span>{reports.length}件</span></h3>
    <ol className="timeline">
      {reports.map((r, i) => {
        const prior = reports.slice(i + 1).find(item => item.revision);
        const takeover = r.revision && prior && prior.source !== r.source && r.source !== "user";
        return <li key={r.requestId}>
          {takeover ? <GitPullRequestArrow /> : <ClipboardCheck />}
          <p>{r.revision ? "版" + r.revision : r.decision === "superseded" ? "途中経過 ・ 同じ応答に続報あり" : r.reason && reasons[r.reason]}
            {r.adopted ? " ・ 採用" : r.resume ? " ・ 再開" : r.source === "user" ? " ・ 訂正" : takeover ? " ・ 引き継ぎ" : ""}
            {r.decision === "accept" ? " ・ 採用済み" : r.decision === "keep" ? " ・ 見送り" : ""}</p>
          <Report report={r} row={detail.row} />
          <small>場所 <code>{r.worktreeId}</code></small>
        </li>;
      })}
    </ol>
    {links.length > 0 && <><h3>関連する作業場所</h3>
      {links.map((l, i) => <p key={i}>{l.role === "review" ? "レビュー" : "作業"} ・ {l.branch ?? "ブランチなし"}
        <br /><code>{l.worktreeId}</code><br /><small>{stamp(l.startedAt)} 〜 {l.endedAt && stamp(l.endedAt)}</small></p>)}</>}
  </section>;
}
