import { useEffect, useEffectEvent, useRef, useState } from "react";
import { CheckCircle2, FolderMinus, LoaderCircle, Trash2, TriangleAlert, X } from "lucide-react";
import type { CleanupJob, CleanupPreview, CleanupResult } from "../board/cleanup.ts";
import { Modal } from "./Projects.tsx";
import { products, stages, states } from "./view.ts";
import "./cleanup.css";

export interface Selection {
  mode: "single" | "candidates" | "residual";
  ids: string[];
  historyKey?: string;
}

export function CandidateBar({ ids, checked, change, review }: {
  ids: string[]; checked: string[]; change: (ids: string[]) => void; review: (() => void) | undefined;
}) {
  const all = useRef<HTMLInputElement>(null);
  useEffect(() => {
    if (all.current) all.current.indeterminate = !!checked.length && checked.length < ids.length;
  }, [checked.length, ids.length]);
  return <div className="candidate-bar">
    <p>基準ブランチに取り込み済みで、未コミット変更のない追加ワークツリーです。稼働中のものも含みます。</p>
    <label className="cleanup-check">
      <input ref={all} type="checkbox" checked={checked.length === ids.length} disabled={ids.length > 100}
        onChange={event => change(event.target.checked ? ids : [])} />表示中のすべてを選択
    </label>
    <span role="status">{checked.length}件選択{ids.length > 100 && "（上限100件）"}</span>
    <button className="secondary" disabled={!review || !checked.length} onClick={review}><FolderMinus />削除内容を確認</button>
  </div>;
}

function size(bytes: number) {
  const i = Math.min(4, Math.max(0, Math.floor(Math.log2(bytes || 1) / 10)));
  return (bytes / 1024 ** i).toLocaleString("ja-JP", { maximumFractionDigits: 1 }) + " " + ["B", "KiB", "MiB", "GiB", "TiB"][i];
}

interface CleanupActions<S extends Selection> {
  preview: (selection: S, signal: AbortSignal) => Promise<CleanupPreview>;
  confirm: (selection: S, approval: { confirmation: string; branches: string[]; includeIgnored: boolean; allowWarnings: boolean; residual?: boolean }) =>
    Promise<CleanupJob | null>;
  status: (selection: S, id: string) => Promise<CleanupJob>;
}

interface Tracked<S> { selection: S; preview: CleanupPreview; job: CleanupJob }

export function useCleanup<S extends Selection>(actions: CleanupActions<S>, started: () => void,
  finished: (result?: CleanupResult) => void) {
  const [selection, review] = useState<S>();
  const [tracked, track] = useState<Tracked<S>>();
  const [details, open] = useState(false);
  const job = tracked?.job;
  const running = !!job && job.phase !== "done" && job.phase !== "failed";
  const read = useEffectEvent(actions.status);
  const finish = useEffectEvent(finished);
  const target = tracked?.selection;
  const id = job?.id;
  useEffect(() => {
    if (!running || !target || !id) return;
    let active = true, errors = 0;
    async function poll(selection: S, id: string) {
      let next: CleanupJob;
      try {
        next = await read(selection, id);
        errors = 0;
      } catch {
        if (!active) return;
        if (++errors < 3) { timer = window.setTimeout(() => poll(selection, id), 1500); return; }
        track(old => old && { ...old, job: { ...old.job, phase: "failed" } });
        finish();
        return;
      }
      if (!active) return;
      track(old => !old || (old.job.phase === next.phase && old.job.completed === next.completed) ? old : { ...old, job: next });
      if (next.phase === "done" || next.phase === "failed") finish(next.result);
      else timer = window.setTimeout(() => poll(selection, id), 700);
    }
    let timer = window.setTimeout(() => poll(target, id), 250);
    return () => { active = false; window.clearTimeout(timer); };
  }, [id, target, running]);

  const current = details ? tracked?.selection : selection;
  const dialog = current && <Cleanup selection={current} actions={actions}
    outcome={details ? tracked : undefined} close={() => { review(undefined); open(false); }}
    accepted={(preview, job) => {
      track({ selection: current, preview, job });
      review(undefined);
      started();
    }} />;
  const notice = job && <CleanupNotice job={job} show={() => open(true)} dismiss={() => track(undefined)} />;
  return { dialog, notice, review, running };
}

function CleanupNotice({ job, show, dismiss }: { job: CleanupJob; show: () => void; dismiss: () => void }) {
  const { result, phase, completed, total } = job;
  const deleted = result?.results.filter(r => r.removed).length ?? 0;
  const problem = phase === "failed" || result?.refreshFailed || result?.results.some(r => r.error || !r.removed);
  const labels = { waiting: "削除待ち", checking: "削除前の再確認中", removing: "削除中", refreshing: "一覧を更新中" };
  return <div className={problem ? "cleanup-notice caution" : "cleanup-notice"}>
    <span role="status">
      {phase === "failed" ? <><TriangleAlert />削除結果が不明です。再取得してください。</> :
        phase === "done" ? <>{problem ? <TriangleAlert /> : <CheckCircle2 />}{deleted}件を削除{problem && "・要確認"}</> :
        <><LoaderCircle className="spin" />{labels[phase]}<span>{phase === "waiting" || phase === "refreshing" ? completed : completed + 1} / {total}件</span></>}
    </span>
    {result && <button onClick={show}>削除結果を見る</button>}
    {(result || phase === "failed") && <button className="icon" aria-label="削除通知を閉じる" onClick={dismiss}><X /></button>}
  </div>;
}

function Cleanup<S extends Selection>({ selection, close, accepted, actions, outcome }: {
  actions: CleanupActions<S>; selection: S; close: () => void;
  outcome: Tracked<S> | undefined; accepted: (preview: CleanupPreview, job: CleanupJob) => void;
}) {
  const [preview, show] = useState<CleanupPreview | undefined>(outcome?.preview);
  const [error, warn] = useState("");
  const result = outcome?.job.result;
  const [branches, setBranches] = useState<string[]>([]);
  const [includeIgnored, allowIgnored] = useState(false);
  const [allowWarnings, setAllowWarnings] = useState(false);
  const [busy, lock] = useState(false);
  const inspect = useEffectEvent(actions.preview);
  useEffect(() => {
    if (outcome) return;
    const controller = new AbortController();
    inspect(selection, controller.signal)
      .then(data => { if (!controller.signal.aborted) show(data); }).catch(e => { if (!controller.signal.aborted) warn(e.message); });
    return () => controller.abort();
  }, [selection, outcome]);
  const items = preview?.items ?? [];
  const eligible = items.filter(item => !item.blocked);
  const bytes = eligible.reduce((total, item) => total + (item.bytes ?? 0), 0);
  const ignored = eligible.reduce((sum, item) => sum + item.ignored, 0);
  const warned = eligible.filter(item => item.warnings.length).length;
  const allowed = !!preview?.confirmation && (!ignored || includeIgnored) && (!warned || allowWarnings);
  const residual = selection.mode === "residual";
  const partial = result?.results.filter(r => r.partial).length ?? 0;
  const failed = result?.results.filter(r => r.failed).length ?? 0;
  const deleted = result?.results.filter(r => r.removed).length ?? 0;
  const skipped = items.length - deleted - partial - failed;
  const dismiss = () => { if (!busy) close(); };

  async function remove() {
    if (!allowed || !preview?.confirmation || busy) return;
    lock(true);
    try {
      const job = await actions.confirm(selection, {
        confirmation: preview.confirmation, branches, includeIgnored, allowWarnings, ...(residual && { residual: true }),
      });
      if (!job) { close(); return; }
      accepted(preview, job);
    } catch (e) {
      warn((e as Error).message + " 処理結果は一覧を再取得して確認してください。");
    } finally {
      lock(false);
    }
  }

  return <Modal label={residual ? "残ったフォルダの削除" : "ワークツリーの削除"} className="cleanup" close={dismiss}>
    <header>
      <h2><FolderMinus />{result ? "削除結果" : residual ? "残ったフォルダの削除" : "ワークツリーの削除"}</h2>
      <button className="icon" aria-label="閉じる" onClick={dismiss} disabled={busy}><X /></button>
    </header>
    <div className="cleanup-body">
      {error && <p className="warning" role="alert">{error}</p>}
      {!preview && !error && <p role="status"><LoaderCircle className="spin" /> {selection.ids.length}件の登録とファイルを確認中…</p>}
      {preview && !error && <>
        {result ? <>
          <p className="cleanup-total" role="status">{residual ? "残ったフォルダ" : "ワークツリー"} {deleted}件を削除
            {partial > 0 && ` ・ ${partial}件は一部削除`}{failed > 0 && ` ・ ${failed}件は削除失敗`}{skipped > 0 && ` ・ ${skipped}件を見送り`}</p>
          {result.refreshFailed && <p className="warning">履歴を更新できませんでした。一覧で再取得してください。</p>}
        </> : <>
          <p className="cleanup-total">削除対象 {eligible.length}件 ・ 約 {size(bytes)}
            {items.length > eligible.length && "　対象外 " + (items.length - eligible.length) + "件"}</p>
          {!!eligible.length && (residual
            ? <p>照合したファイルと空のフォルダを削除します。ごみ箱には入りません。ブランチと作業履歴は残ります。</p>
            : <p>下記の作業フォルダと Git の登録を削除します。ごみ箱には入りません。作業履歴とリモートブランチは残ります。</p>)}
        </>}
        {items.map(item => {
          const status = result?.results.find(r => r.id === item.id);
          const reason = item.blocked || status?.error;
          return <article key={item.id} className="cleanup-item">
            <h3>{item.project}<span>{item.bytes === null ? "対象外" : size(item.bytes)}</span></h3>
            <code className="cleanup-path">{item.path}</code>
            <p><code>{item.branch ?? "ブランチなし"} ・ {item.head?.slice(0, 12)}</code></p>
            {reason && <p className="warning"><TriangleAlert /> {reason}</p>}
            {status?.removed && !status.error && <p className="removed"><CheckCircle2 /> {residual ? "残っていたフォルダを削除しました。" : status.branchRemoved ?
              "作業フォルダとローカルブランチを削除しました。" : "作業フォルダを削除しました。"}</p>}
            {!result && !item.blocked && <>
              {selection.historyKey && <p>現在のワークツリーの状態</p>}
              {residual ? <p>Git 登録削除済み ・ 残存ファイル {item.files}件</p> : <p className="muted">{stages[item.stage]} ・ {item.sessions.length ?
                [...new Set(item.sessions.map(s => products[s.source] + " " + states[s.state]))].join("、") : "稼働通知なし"}</p>}
              <p className={item.integrated ? "muted" : "warning"}>{item.integrated ? "取り込み済み" : "取り込み未確認"}
                {item.target && <> → <code>{item.target}</code></>} ・ {residual ? "残存ファイル照合済み" : "未コミット変更なし"}</p>
              {item.warnings.map(warning => <p key={warning} className="warning"><TriangleAlert /> {warning}</p>)}
              {item.ignored > 0 && <p className="warning">無視ファイル {item.ignored}件
                <br /><code>{item.examples.join("、")}{item.ignored > item.examples.length && " ほか"}</code></p>}
              {item.canDeleteBranch ? <label className="cleanup-check">
                <input type="checkbox" disabled={busy} checked={branches.includes(item.id)}
                  onChange={event => setBranches(event.target.checked ? [...branches, item.id] : branches.filter(i => i !== item.id))} />
                <span>ローカルブランチ <code>{item.branch}</code> も削除</span>
              </label> : !residual && item.branch && <p className="muted">このローカルブランチは保護されます。</p>}
            </>}
          </article>;
        })}
        {!result && !!eligible.length && <div className="cleanup-ack">
          <p>使用中のエディターやエージェントを閉じてください。確認後に状態が変わった対象は見送ります。</p>
          {warned > 0 && <label className="cleanup-check">
            <input type="checkbox" checked={allowWarnings} disabled={busy} onChange={event => setAllowWarnings(event.target.checked)} />
            <span>注意事項がある {warned}件を確認し、それでも削除することに同意します</span>
          </label>}
          {ignored > 0 && <label className="cleanup-check">
            <input type="checkbox" checked={includeIgnored} disabled={busy} onChange={event => allowIgnored(event.target.checked)} />
            <span>Git で無視されているファイル {ignored}件も削除します</span>
          </label>}
        </div>}
      </>}
    </div>
    <footer>
      <button className="secondary" disabled={busy} onClick={dismiss}>{result || error || (preview && !eligible.length) ? "閉じる" : "キャンセル"}</button>
      {!result && !error && !!eligible.length && <button className="danger" disabled={busy || !allowed} onClick={remove}>
        {busy ? <><LoaderCircle className="spin" />確認中…</> : <><Trash2 />{residual ? "残ったフォルダを削除する" : eligible.length + "件を削除する"}</>}
      </button>}
    </footer>
  </Modal>;
}
