import { useEffect, useId, useLayoutEffect, useRef, useState } from "react";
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
    {error && <p role="alert">{exporting ? "保存先とログイン状態を確認してください。既存ファイルは上書きできません。" :
      "ファイルと転送キーを確認してください。既存の接続設定は上書きできません。"}</p>}
  </div>;
}

function Summary({ request, removing = false }: { request: RequestInfo; removing?: boolean }) {
  return <div className="share-summary">
    <h3>{request.name} <span>照合番号　{request.ticket.slice(0, 8)}</span></h3>
    <p>{removing ? "この PC の登録を解除" : request.projects.length ? request.projects.join("、") : "端末の登録のみ・作業の送信なし"}</p>
    {!!request.projects.length && <p>標準項目{request.text && " ＋ 報告の詳細"}{request.history && " ＋ Git 履歴"}</p>}
    <small>申請期限　{stamp(request.expiresAt)}</small>
  </div>;
}

function Choose({ board, initial, deviceName, run, busy, editing }: {
  board: Places; initial: Choices; run: Execute; busy: boolean; editing: (dirty: boolean) => void;
  deviceName: string | undefined;
}) {
  const projects = board.projects.filter(p => p.monitoring && !p.localOnly);
  const nameId = useId();
  const [name, rename] = useState(initial.name);
  const [text, allowText] = useState(initial?.text ?? false);
  const [history, allowHistory] = useState(initial?.history ?? false);
  const [chosen, select] = useState<Record<string, string>>(() =>
    Object.fromEntries(initial?.projects.map(p => [p.project, p.name]) ?? []));
  const items = projects.filter(p => Object.hasOwn(chosen, p.id)).map(p => ({ project: p.id, name: chosen[p.id]!.trim() }));
  const valid = alias.safeParse(name.trim()).success && items.every(p => alias.safeParse(p.name).success);
  const dirty = initial.name !== name.trim() || initial.text !== text || initial.history !== history ||
    initial.projects.length !== items.length || items.some(p => !initial.projects.some(v => v.project === p.project && v.name === p.name));
  useLayoutEffect(() => { editing(dirty); return () => editing(false); }, [dirty, editing]);
  return <form onSubmit={e => {
    e.preventDefault();
    if (!busy && valid && items.length <= 16) run({ action: "save",
      choices: { name: name.trim(), projects: items, text, history } });
  }}>
    <div className="share-tools">
      <label htmlFor={nameId}>PC の表示名</label>
      {deviceName && <button type="button" className="use-device-name" disabled={busy || name === deviceName}
        onClick={() => rename(deviceName)}>Windows の名前を使う</button>}
      <input id={nameId} placeholder="例　自宅のノート" value={name} onChange={e => rename(e.target.value)} />
    </div>
    <div>
      <h3>共有するプロジェクト<small>{items.length} / 16</small></h3>
      <p>新しいプロジェクトは最初からオンです。共有しないものはチェックを外して保存してください。「この PC のみ」と監視停止中のものは対象外です。</p>
      {!projects.length && <p>「プロジェクトを追加」から共有するリポジトリを登録できます。</p>}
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
    {items.length > 16 && <p className="warning">共有対象を16件以内にしてください。</p>}
    {dirty && <p role="status">変更を保存すると次の送信から反映します。</p>}
    <footer><button className="primary" disabled={busy || !valid || items.length > 16}>共有設定を保存</button></footer>
  </form>;
}

export function Sharing({ board }: { board: Places }) {
  const [data, set] = useState<Status>();
  const [error, warn] = useState(false);
  const [confirm, check] = useState("");
  const [dirty, editing] = useState(false);
  const [removing, remove] = useState(false);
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
  const { ready, state, registered, enabled, authorized, draft, busy, message, choices, pending, deviceName } = data;
  return <section className="pc-sharing">
    <div className="share-state">
      <h3><Cloud />{choices?.name ?? "この PC"}　{state}</h3>
      {registered && <button className={enabled ? "secondary" : "primary"} disabled={!enabled && (busy || !authorized || dirty || !!data.limit || !!draft)}
        onClick={() => run({ action: enabled ? "pause" : "resume" })}>
        {enabled ? <><Pause />共有をオフにする</> : "共有をオンにする"}</button>}
    </div>
    {!ready ? state === "未設定" ? <Transfer generation={generation} exporting={false} refresh={() => run({ action: "status" })} /> :
      <p>Windows 用の接続設定と登録情報を確認し、トレイから終了して起動し直してください。</p> : <>
      <p>この PC の送信は起動するたびにオフになります。オンにすると選んだ対象をトレイでも送信します。オフにしても送信済みの内容と「全 PC」の閲覧は残ります。</p>
      {data.reports.map(r => <div className="share-progress" key={r.project}>
        <b>{choices?.projects.find(p => p.project === r.project)?.name}</b>
        <span>{r.state}{r.omitted > 0 && "・除外 " + r.omitted + "項目"}</span>
        {!!r.at && <small>最終送信　{stamp(new Date(r.at).toISOString())}</small>}
      </div>)}
      {message && <p className="notice" role="status">{message}</p>}
      {busy && !draft && <p role="status">{data.signingIn ? <>ブラウザでログインを完了してください。
        <button className="link" onClick={() => run({ action: "cancel" })}>ログインを中止</button></> : "設定を確認しています…"}</p>}
      {!authorized && !busy && <>
        <p>{registered ? "登録済みの PC です。共有設定と「全 PC」で同じログインを使います。" :
          "所有者の Google アカウントで初回ログインすると、この PC を自動登録します。2台目以降は登録済み PC で承認します。"}</p>
        {!registered && !draft && !choices && <p>{deviceName
          ? <>Windows のデバイス名「{deviceName}」を PC の表示名として登録します。</>
          : "Windows のデバイス名を使えないため、仮の表示名で登録します。"}</p>}
        <p>ログイン状態はこの Windows ユーザーに保存されます。</p>
        <button className="primary" onClick={() => run({ action: "login" })}>Google でログイン</button>
        {message && <button className="link" onClick={() => run({ action: "logout" })}>ログアウト</button>}
      </>}
      {authorized && <div className="share-tools">
        {registered && <button className="secondary" disabled={busy} onClick={() => run({ action: "refresh" })}><RefreshCw />承認待ちを更新</button>}
        {!registered && !draft && <button className="primary" disabled={busy} onClick={() => run({ action: "login" })}>この PC を登録</button>}
        <button className="link" disabled={busy} onClick={() => run({ action: "logout" })}>ログアウト</button>
      </div>}
      {enabled && <p>ログアウト後も端末からの送信は続きます。止めるには「共有をオフにする」を押してください。</p>}
      {authorized && pending.map(r => <section key={r.ticket} className="share-request">
        <h3>別の PC からの申請</h3>
        <Summary request={r} />
        <p>申請元と照合番号が同じことを確認してください。</p>
        <label><input type="checkbox" checked={confirm === r.ticket}
          onChange={e => check(e.target.checked ? r.ticket : "")} />申請元の PC と照合しました</label>
        <button className="primary" disabled={busy || confirm !== r.ticket}
          onClick={() => { check(""); run({ action: "approve", ticket: r.ticket }); }}>この PC の追加を承認</button>
      </section>)}
      {authorized && registered && !draft ? <Transfer generation={generation} exporting refresh={() => run({ action: "status" })} /> :
        !draft && <div className="share-summary"><h3>別の PC を準備</h3><p>ログインと端末登録が完了すると、ここから設定ファイルを作成できます。共有はオフのままで構いません。</p></div>}
      {draft ? <>
        <Summary request={draft} removing={data.purpose === "remove"} />
        {!draft.approved && <p>登録済み PC の「共有設定」で「承認待ちを更新」を押し、番号を照合して承認してください。この画面で登録完了を待てます。</p>}
        {data.purpose === "scope" && <p>共有範囲の変更が保留中です。内容を確認してください。</p>}
        <footer>
          <button className="link" disabled={busy} onClick={() => run({ action: "discard" })}>申請を破棄</button>
          <button className={data.purpose === "remove" ? "danger" : "primary"} disabled={!authorized || busy}
            onClick={() => run({ action: "finish" })}><Check />{data.purpose === "remove" ? "解除を再試行" : "登録状況を確認"}</button>
        </footer>
      </> : authorized && registered && choices && <>
        <Choose key={JSON.stringify(choices)} board={board} initial={choices} deviceName={deviceName} run={run} busy={busy} editing={editing} />
        {removing ? <div className="share-summary"><p>登録を解除するとこの PC の作業を共有一覧から外します。最後の1台は解除できません。</p>
          <button className="secondary" onClick={() => remove(false)}>キャンセル</button>
          <button className="danger" disabled={busy} onClick={() => { remove(false); run({ action: "remove" }); }}>登録を解除する</button>
        </div> : <button className="link" disabled={busy} onClick={() => remove(true)}>この PC の登録を解除…</button>}
      </>}
    </>}
  </section>;
}
