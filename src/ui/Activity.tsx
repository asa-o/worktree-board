import { useState } from "react";
import { Activity, Check, CircleAlert, LoaderCircle, Radio, Undo2, X } from "lucide-react";
import { isAction, isWaiting, type Board, type BoardRow, type Detail, type Reception, type Session } from "../board/model.ts";
import type { Source } from "../contracts.ts";
import type { Save } from "./api.ts";
import { Modal } from "./Settings.tsx";
import { included, live, notifications, primary, products, sessionStates, stages, stamp, states } from "./view.ts";

const issues = {
  write: "受信箱への保存失敗", busy: "同時受信の待機時間超過", timeout: "受信時間超過",
  registry: "登録情報を更新できません", inbox: "受信箱を確認できません", database: "DB の保存に失敗しました",
};
const held = {
  role: "親子を特定できません", turn: "現在の応答と照合できません", order: "古い通知",
  place: "作業場所が異なります", closed: "応答またはセッション終了後",
};

export function connection(reception: Reception, source: Source) {
  const { lastAt, error } = reception.sources[source];
  if (!reception.enabled) return "受信停止";
  if (error && (!lastAt || error.at >= lastAt)) return "保存失敗";
  return lastAt ? "受信あり" : "未確認";
}

export function Diagnostics({ board, close }: { board: Board; close: () => void }) {
  const { reception, observedAt } = board;
  return <Modal label="連携診断" close={close}>
    <header><h2><Radio />連携診断</h2><button className="icon" aria-label="診断を閉じる" onClick={close}><X /></button></header>
    <p>Git の最終走査　{observedAt ? stamp(observedAt) : "未走査"}</p>
    {reception.enabled ? <>
      <p>受信箱の未処理 {reception.pending}件 ・ 起動後の不正または対象外の通知 {reception.invalid}件</p>
      {reception.overdue && <p className="warning">受信箱に24時間以上残っている通知があります。監視停止中のプロジェクトと保存先を確認してください。</p>}
      {reception.failure && <p className="warning">{issues[reception.failure]}。保存先と空き容量を確認してください。自動で再試行します。</p>}
    </> : <p>メモリだけでの試用中はフックを受信しません。保存先を指定して起動してください。</p>}
    {(["claude", "codex"] as const).map(source => {
      const { lastAt, lastKind, error, lastReportAt, pendingReports, missingReports } = reception.sources[source];
      return <section className="diagnosis" key={source}>
        <h3>{products[source]}<span>{connection(reception, source)}</span></h3>
        <dl>
          <dt>最終通知</dt><dd>{lastAt && lastKind ? notifications[lastKind] + " ・ " + stamp(lastAt) : "未受信"}</dd>
          <dt>場所の照合</dt><dd>{lastAt ? "照合履歴あり" : "未確認"}</dd>
          <dt>最終報告</dt><dd>{lastReportAt ? stamp(lastReportAt) : "未受信"}</dd>
          <dt>要確認</dt><dd>判断待ち {pendingReports}件 ・ 報告なし {missingReports}件</dd>
          <dt>最終エラー</dt><dd>{error ? issues[error.issue] + " ・ " + stamp(error.at) : "記録なし"}</dd>
        </dl>
      </section>;
    })}
    <p>報告なしは、終了した応答のうち同じ参照の報告が届いていない件数です。通知だけでは原因を特定できません。登録先と、元の製品でフックと MCP の有効化・信頼状態を確認してください。</p>
  </Modal>;
}

export function Waiting({ label }: { label: string }) {
  return <span className="signal waiting"><CircleAlert aria-hidden="true" />{label}</span>;
}

function SessionState({ state, archived = false }: { state: Session["state"]; archived?: boolean }) {
  const label = states[state];
  return <span className={"state " + state}>
    {!archived && state === "running" ? <span className="signal working"><LoaderCircle aria-hidden="true" />{label}</span> :
      !archived && (state === "permission" || isWaiting(state)) ? <Waiting label={label} /> : label}
  </span>;
}

export function ActivityCell({ row }: { row: BoardRow }) {
  const session = primary(row.sessions);
  const task = row.progress?.task;
  // 同じ場所で別のセッションが進行中でも、承認要求や回答待ちを件数の中に隠さない。
  const shown = new Set<Session["state"]>();
  const visible = (session ? [session, ...row.sessions.filter(s => s !== session)] : []).flatMap(s => {
    if (s !== session && !live(s) && !isWaiting(s.state)) return [];
    const badges = sessionStates(s).filter(state => !shown.has(state));
    for (const state of badges) shown.add(state);
    return badges.length ? [{ s, badges }] : [];
  });
  const count = row.sessions.filter(s => !visible.some(v => v.s === s) && s.state !== "ended" && s.state !== "moved").length;
  const archived = row.alsoCurrent ? "一覧にも表示" : row.archived === "task" ? "保管済み" :
    row.archived === "ended" ? "登録終了" : "監視停止";
  return <span className="activity">
    {task && <>
      <span>{products[task.source]}</span>
      <span className={"stage " + task.stage}>{task.stage === "awaiting_merge" && included(row.snapshot)
        ? "完了報告待ち" : stages[task.stage]}</span>
    </>}
    {row.archived ? <>
      <small>{archived}</small>
      {!task && <small>{session ? products[session.source] : "最終記録"}</small>}
    </> : <>
      {!!(row.progress?.pending || row.progress?.conflicts) && <Waiting label="報告の判断待ち" />}
      {visible.map(({ s, badges }) => <span className="activity-item" key={badges[0]}>
        {(task?.source !== s.source || visible.length > 1) && <span>
          {s.source === "claude" ? "Claude" : "Codex"}{s.parent && "（子）"}
        </span>}
        {badges.map(state => <SessionState key={state} state={state} />)}
      </span>)}
      {count > 0 && <small>ほか {count}件</small>}
      {!session && <small>未接続</small>}
      {!task && <small>段階未報告</small>}
    </>}
  </span>;
}

function FollowUpAction({ place, questionId, state, source, save }: {
  place: string; questionId: string; state: Session["state"]; source: Source; save: Save;
}) {
  const action = isAction(state);
  const handled = state === "question_handled" || state === "action_handled";
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState("");
  async function change() {
    setSaving(true);
    setError("");
    try { await save("worktrees/" + place + "/question", { questionId, handled: !handled }); }
    catch (e) { setError((e as Error).message); }
    finally { setSaving(false); }
  }
  return <div className="question-action">
    <small role="status">{handled ? "ボード上で対応済みにしました。" :
      action ? "Codex の返答から操作待ちと推定しました。必要な操作を Codex で確認してください。" :
      source === "codex" ? "質問の後に入力がないまま処理が終了しました。返信が不要なら対応済みにできます。" :
      "Claude の返答から回答待ちと推定しました。返信が不要な場合も、ここで対応済みにできます。"}</small>
    <button className={handled ? "secondary" : "primary"} disabled={saving} onClick={change}>
      {handled ? <Undo2 /> : <Check />}{saving ? "保存中…" : handled ? (action ? "操作待ちに戻す" : "回答待ちに戻す") : "対応済みにする"}
    </button>
    {error && <small className="warning" role="alert">{error}</small>}
  </div>;
}

export function Sessions({ row, save }: { row: BoardRow; save: Save }) {
  const { sessions } = row;
  return <section className={row.archived ? "sessions archived" : "sessions"}>
    <h3>担当と稼働<span>{sessions.length ? sessions.length + " セッション" : "未接続"}</span></h3>
    {sessions.map(s => <div className="session" key={s.questionId ?? s.source + s.key}>
      <span>{products[s.source]} <code>{s.key}</code>{s.parent && "（子）"}</span>
      <span className="session-states">{sessionStates(s).map(state =>
        <SessionState key={state} state={state} archived={!!row.archived} />)}</span>
      <small>{stamp(s.at)}{s.parent && " ・ 親 " + s.parent}
        {s.missingReport && <span className="warning"> ・ 今回の報告なし</span>}</small>
      {!row.archived && s.awaitingReply && <small>Codex で質問を確認してください。次の入力で回答待ちを解除します。</small>}
      {!row.archived && s.source === "codex" && s.state === "awaiting_answer" && !s.questionId &&
        <small>Codex で質問を確認してください。</small>}
      {!row.archived && s.questionId && <FollowUpAction place={row.id} questionId={s.questionId} source={s.source}
        state={s.state} save={save} />}
    </div>)}
    {!row.archived && sessions.filter(s => !s.parent && live(s)).length > 1 &&
      <p className="warning">複数セッションが稼働中です。編集するファイルの重複に注意してください。</p>}
    {!row.archived && sessions.some(s => s.state === "permission") &&
      <p className="warning">承認の照会から10秒以上、処理再開の通知がありません。承認の判断は要求元の製品で行ってください。</p>}
    {sessions.some(s => s.state === "stale") && <p>10分以上通知がありません。長い処理が続いている可能性があります。</p>}
    {!row.progress?.task && <p className="muted">作業段階・次の作業・検証結果は未報告です。</p>}
  </section>;
}

export function ActivityHistory({ records }: { records: Detail["activity"] }) {
  if (!records.length) return null;
  return <section>
    <h3>稼働の履歴<span>直近の通知 最大200件</span></h3>
    <ol className="timeline">
      {records.map((e, i) => <li key={i}>
        <Activity /><small>{stamp(e.at)}</small>
        <p>{products[e.source]} <code>{e.key}</code> ・ {notifications[e.kind]}{e.count > 1 && " × " + e.count}</p>
        {e.held && <p className="warning">記録のみ ・ {held[e.held]}</p>}
      </li>)}
    </ol>
  </section>;
}
