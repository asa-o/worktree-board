import { useEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Check, Cloud, Pause, RefreshCw } from "lucide-react";
import { stamp } from "../../board-view/time.ts";
import { alias } from "../../cloud-contract/sync.ts";
import type { RequestInfo } from "../../cloud-contract/windows-registration.ts";
import type { Operation, Status } from "../enrollment.ts";
import type { Places } from "../protocol.ts";
import { command } from "./monitor.ts";

type Choices = NonNullable<Status["choices"]>;
type Execute = (op: Operation) => void;

function Transfer({ generation, exporting, refresh }: { generation: string; exporting: boolean; refresh: () => void }) {
  const [key, setKey] = useState("");
  const [error, warn] = useState(false);
  const [busy, wait] = useState(false);
  async function pick() {
    wait(true);
    warn(false);
    try {
      const folder = await invoke<string | null>("pick_folder");
      if (!folder) return;
      const operation: Operation = exporting ? { action: "export", folder } : { action: "import", folder, code: key };
      const result = await command<Status>("manage_sharing", { generation, operation });
      if (exporting && result.transferKey) setKey(result.transferKey);
      else if (!exporting && result.ready) refresh();
      else throw new Error();
    } catch { warn(true); }
    finally { wait(false); }
  }
  return <div className="share-summary">
    <h3>{exporting ? "別の PC を準備" : "接続設定の取り込み"}</h3>
    <p>{exporting ? "空のフォルダを選ぶと、暗号化した WorktreeBoard.wtb を作ります。端末の送信資格や初回登録コードは含みません。" :
      "登録済み PC で作成した転送キーを入力し、WorktreeBoard.wtb のあるフォルダを選んでください。信頼できる自分の PC のファイルだけを使ってください。"}</p>
    {exporting && key ? <>
      <label>転送キー（閉じると再表示できません）<input readOnly value={key} onFocus={e => e.target.select()} /></label>
      <p>ファイルとキーは別々に渡し、取り込み後はファイルを削除してください。</p>
    </> : <>
      {!exporting && <label>転送キー<input type="password" autoComplete="off" value={key}
        onChange={e => setKey(e.target.value.trim().toLowerCase())} /></label>}
      <button className="secondary" disabled={busy || !exporting && !/^[a-f0-9]{32}$/.test(key)}
        onClick={pick}>{exporting ? "保存先を選んで作成" : "フォルダを選んで取り込む"}</button>
    </>}
    {error && <p role="alert">{exporting ? "既存ファイルを上書きできません。保存先と本人確認の期限を確認してください。" :
      "ファイルと転送キーを確認してください。既存の接続設定は上書きできません。"}</p>}
  </div>;
}

function Summary({ request }: { request: RequestInfo }) {
  return <div className="share-summary">
    <h3>{request.name} <span>照合番号　{request.ticket.slice(0, 8)}</span></h3>
    <p>{request.projects.length ? request.projects.join("、") : "この PC の登録を解除"}</p>
    {!!request.projects.length && <p>標準項目{request.text && " ＋ 報告の詳細"}{request.history && " ＋ Git 履歴"}</p>}
    <small>申請期限　{stamp(request.expiresAt)}</small>
  </div>;
}

function Choose({ board, initial, run, busy }: { board: Places; initial: Choices | null; run: Execute; busy: boolean }) {
  const projects = board.projects.filter(p => p.monitoring && !p.localOnly);
  const [name, rename] = useState(initial?.name ?? "");
  const [text, allowText] = useState(initial?.text ?? false);
  const [history, allowHistory] = useState(initial?.history ?? false);
  const [chosen, select] = useState<Record<string, string>>(() =>
    Object.fromEntries(initial?.projects.map(p => [p.project, p.name]) ?? []));
  const items = projects.filter(p => Object.hasOwn(chosen, p.id)).map(p => ({ project: p.id, name: chosen[p.id]!.trim() }));
  const valid = alias.safeParse(name.trim()).success && items.every(p => alias.safeParse(p.name).success);
  const remove = !!initial && items.length === 0;
  return <form onSubmit={e => {
    e.preventDefault();
    if (!busy && valid && (items.length || remove)) run({ action: "begin",
      choices: { name: name.trim(), projects: items, text, history } });
  }}>
    <label>PC の表示名<input placeholder="例　自宅のノート" value={name} onChange={e => rename(e.target.value)} /></label>
    <div>
      <h3>共有するプロジェクト<small>{items.length} / 16</small></h3>
      <p>選んだプロジェクトだけを送信します。「この PC のみ」と監視停止中のものは対象外です。</p>
      {!projects.length && <p className="warning">共有できるプロジェクトを先に登録してください。</p>}
      {projects.map((p, i) => {
        const selected = Object.hasOwn(chosen, p.id);
        return <div className="share-choice" key={p.id}>
          <label><input type="checkbox" checked={selected} disabled={!selected && items.length >= 16}
            onChange={() => {
              const next = { ...chosen };
              if (selected) delete next[p.id];
              else next[p.id] = alias.safeParse(p.name).data ?? "プロジェクト " + (i + 1);
              select(next);
            }} />{p.name}</label>
          {selected && <input value={chosen[p.id]} aria-label={p.name + " の共有名"}
            onChange={e => select({ ...chosen, [p.id]: e.target.value })} />}
        </div>;
      })}
    </div>
    {!!items.length && <div>
      <h3>共有する内容</h3>
      <p>標準で共有名、件名、ブランチ、比較先、稼働・進捗・検証、Git の状態、時系列、通知を送信します。同じ GitHub の取得先と送信先は照合用の値でまとめます。</p>
      <label><input type="checkbox" checked={text} onChange={e => allowText(e.target.checked)} />報告の詳細（次の作業・確認結果・残り）</label>
      <label><input type="checkbox" checked={history} onChange={e => allowHistory(e.target.checked)} />Git 履歴（件名・作成者・参照・コミット ID）</label>
      <p>共有名や件名、履歴の内容に秘密を含めないでください。フォルダのパスや会話は送りません。</p>
    </div>}
    {!valid && <p>表示名と共有名は各40文字以内で、パス・URL・メールアドレスなどを含めずに入力してください。</p>}
    {remove && <p className="warning">対象が0件です。確定するとこの PC の登録を解除します。最後の1台は共有停止を使ってください。</p>}
    <footer><button className={remove ? "danger" : "primary"} disabled={busy || !valid || !initial && !items.length}>
      {remove ? "解除内容を確認" : "登録を申請して確認"}</button></footer>
  </form>;
}

export function Sharing({ board }: { board: Places }) {
  const [data, set] = useState<Status>();
  const [error, warn] = useState(false);
  const [confirm, check] = useState("");
  const seq = useRef(0);
  const generation = board.generation;
  function run(operation: Operation) {
    const id = ++seq.current;
    void command<Status>("manage_sharing", { generation, operation }).then(v => {
      if (seq.current === id) { set(v); warn(false); }
    }).catch(() => { if (seq.current === id) warn(true); });
  }
  useEffect(() => {
    const timer = setTimeout(() => run({ action: "status" }), !data ? 0 : data.busy ? 700 : 5000);
    return () => clearTimeout(timer);
  }, [data, generation]);
  if (error) return <p role="alert">共有設定を取得できません。<button onClick={() => run({ action: "status" })}>再取得</button></p>;
  if (!data) return <p>共有設定を確認中…</p>;
  const { ready, state, registered, enabled, authorized, draft, busy, message, choices, pending } = data;
  return <section className="pc-sharing">
    <div className="share-state">
      <h3><Cloud />{choices?.name ?? "この PC"}　{state}</h3>
      {registered && <button className="secondary" disabled={busy && !enabled}
        onClick={() => run({ action: enabled ? "pause" : "resume" })}>
        {enabled ? <><Pause />共有を停止</> : "共有を再開"}</button>}
    </div>
    {!ready ? state === "未設定" ? <Transfer generation={generation} exporting={false} refresh={() => run({ action: "status" })} /> :
      <p>Windows 用の接続設定と登録情報を確認し、トレイから終了して起動し直してください。</p> : <>
      <p>画面を閉じても、閲覧からログアウトしても送信は続きます。停止しても送信済みの内容は残ります。</p>
      {data.reports.map(r => <div className="share-progress" key={r.project}>
        <b>{choices?.projects.find(p => p.project === r.project)?.name}</b>
        <span>{r.state}{r.omitted > 0 && "・除外 " + r.omitted + "項目"}</span>
        {!!r.at && <small>最終送信　{stamp(new Date(r.at).toISOString())}</small>}
      </div>)}
      {message && <p className="notice" role="status">{message}</p>}
      {busy && <p role="status">処理中です。ログイン時はブラウザで本人確認を完了してください。
        <button className="link" onClick={() => run({ action: "cancel" })}>ログインを中止</button></p>}
      {!authorized && !busy && <>
        <p>{registered ? "共有範囲の変更や別の PC の承認には、本人確認が必要です。" :
          "所有者の Google アカウントで本人確認し、共有するプロジェクトを選んでください。2台目以降は登録済み PC で承認します。"}</p>
        <button className="primary" onClick={() => run({ action: "login" })}>Google で本人確認</button>
      </>}
      {authorized && <div className="share-tools">
        {registered && <button className="secondary" disabled={busy} onClick={() => run({ action: "refresh" })}><RefreshCw />承認待ちを更新</button>}
        <button className="link" disabled={busy} onClick={() => run({ action: "logout" })}>管理を終了</button>
      </div>}
      {authorized && pending.map(r => <section key={r.ticket} className="share-request">
        <h3>別の PC からの申請</h3>
        <Summary request={r} />
        <p>申請元と照合番号が同じことを確認してください。</p>
        <label><input type="checkbox" checked={confirm === r.ticket}
          onChange={e => check(e.target.checked ? r.ticket : "")} />申請元の PC と照合しました</label>
        <button className="primary" disabled={busy || confirm !== r.ticket}
          onClick={() => { check(""); run({ action: "approve", ticket: r.ticket }); }}>この PC の追加を承認</button>
      </section>)}
      {authorized && registered && !draft && <Transfer generation={generation} exporting refresh={() => run({ action: "status" })} />}
      {draft ? <>
        <Summary request={draft} />
        {!draft.approved && <p>登録済み PC の「共有設定」で本人確認し、申請を承認してください。承認後2分以内にこちらで確定します。</p>}
        {!!draft.projects.length && <p>確定すると選択した範囲の送信を開始します。変更前の共有一覧は置き換わります。</p>}
        <footer>
          <button className="link" disabled={busy} onClick={() => run({ action: "discard" })}>申請を破棄</button>
          <button className={draft.projects.length ? "primary" : "danger"} disabled={!authorized || busy}
            onClick={() => run({ action: "finish" })}><Check />{draft.projects.length ? "確定して共有を開始" : "登録を解除する"}</button>
        </footer>
      </> : authorized && <Choose board={board} initial={choices} run={run} busy={busy} />}
    </>}
  </section>;
}
