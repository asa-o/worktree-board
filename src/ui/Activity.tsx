import { Activity, Radio, X } from "lucide-react";
import type { BoardRow, Detail, Reception } from "../board/model.ts";
import type { Source } from "../contracts.ts";
import { Modal } from "./Settings.tsx";
import { live, notifications, primary, products, stamp, states } from "./view.ts";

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

export function Diagnostics({ reception, close }: { reception: Reception; close: () => void }) {
  return <Modal label="連携診断" close={close}>
    <header><h2><Radio />連携診断</h2><button className="icon" aria-label="診断を閉じる" onClick={close}><X /></button></header>
    {reception.enabled ? <>
      <p>受信箱の未処理 {reception.pending}件 ・ 起動後の不正または対象外の通知 {reception.invalid}件</p>
      {reception.failure && <p className="warning">{issues[reception.failure]}。保存先と空き容量を確認してください。自動で再試行します。</p>}
    </> : <p>メモリだけでの試用中はフックを受信しません。保存先を指定して起動してください。</p>}
    {(["claude", "codex"] as const).map(source => {
      const { lastAt, lastKind, error } = reception.sources[source];
      return <section className="diagnosis" key={source}>
        <h3>{products[source]}<span>{connection(reception, source)}</span></h3>
        <dl>
          <dt>最終通知</dt><dd>{lastAt && lastKind ? notifications[lastKind] + " ・ " + stamp(lastAt) : "未受信"}</dd>
          <dt>場所の照合</dt><dd>{lastAt ? "照合履歴あり" : "未確認"}</dd>
          <dt>最終エラー</dt><dd>{error ? issues[error.issue] + " ・ " + stamp(error.at) : "記録なし"}</dd>
        </dl>
      </section>;
    })}
    <p>受信履歴は現在の接続を保証しません。未受信の場合は登録先と、元の製品でフックの有効化・信頼状態を確認してください。進捗報告は未対応です。</p>
  </Modal>;
}

export function ActivityCell({ row }: { row: BoardRow }) {
  const session = primary(row.sessions);
  const count = row.sessions.filter(s => s !== session && s.state !== "ended" && s.state !== "moved").length;
  return <span className="activity">
    {row.archived ? <><span>{row.archived === "ended" ? "登録終了" : "監視停止"}</span>
      <small>{session ? products[session.source] : "最終記録"}</small></> : <>
      {session && <span>{session.source === "claude" ? "Claude" : "Codex"}{session.parent && "（子）"}{count > 0 && " +" + count}</span>}
      {session ? <span className={"state " + session.state}>{states[session.state]}</span> : <span>未接続</span>}
      <small>段階未報告</small>
    </>}
  </span>;
}

export function Sessions({ row }: { row: BoardRow }) {
  const { sessions } = row;
  return <section className="sessions">
    <h3>担当と稼働<span>{sessions.length ? sessions.length + " セッション" : "未接続"}</span></h3>
    {sessions.map(s => <div className="session" key={s.source + s.key}>
      <span>{products[s.source]} <code>{s.key}</code>{s.parent && "（子）"}</span>
      <span className={"state " + s.state}>{states[s.state]}</span>
      <small>{stamp(s.at)}{s.parent && " ・ 親 " + s.parent}</small>
    </div>)}
    {!row.archived && sessions.filter(s => !s.parent && live(s)).length > 1 &&
      <p className="warning">複数セッションが稼働中です。編集するファイルの重複に注意してください。</p>}
    {!row.archived && sessions.some(s => s.state === "permission") &&
      <p className="warning">承認の判断は要求元の製品で行ってください。</p>}
    {sessions.some(s => s.state === "stale") && <p>10分以上通知がありません。長い処理が続いている可能性があります。</p>}
    <p className="muted">作業段階・次の作業・検証結果は未報告です。</p>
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
