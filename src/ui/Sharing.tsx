import { optionLabels, options, type Option } from "../cloud-contract/view.ts";
import { useEffect, useState } from "react";
import { Cloud, CloudOff, SlidersHorizontal } from "lucide-react";
import type { Project } from "../board/model.ts";
import type { LocalInfo } from "../cloud/local.ts";
import type { Field } from "../cloud-contract/sync.ts";
import { fieldLabels } from "../cloud-contract/labels.ts";
import { permitLabel } from "./session.ts";
import { api, embedded, enroll, notifyHost } from "./api.ts";

function Switch({ data, busy, update }: { data: LocalInfo; busy: boolean; update: (input: object) => void }) {
  const on = data.automatic ? !data.paused : data.bindings.some(b => b.status === "active");
  const count = data.bindings.filter(b => b.status === "active" || b.status === "paused").length;
  return <button type="button" role="switch" aria-label="この PC のデータ共有" aria-checked={on}
    className="share-switch" disabled={busy} title={"許可済みの" + count + "件の送信を" + (on ? "停止" : "再開") + "します。共有済みデータは残ります。"}
    onClick={() => update({ kind: "sharing", on: !on })}>
    {on ? <Cloud /> : <CloudOff />}共有 {on ? "オン" : "オフ"}<span aria-hidden="true" />
  </button>;
}

export function ShareControl({ settings, editing }: { settings: () => void; editing: boolean }) {
  const [data, set] = useState<LocalInfo>();
  const [error, fail] = useState(false);
  const [busy, wait] = useState(false);
  useEffect(() => {
    if (editing || busy) return;
    let current = true;
    function read() {
      void api<LocalInfo>("sharing").then(value => { if (current) set(value); })
        .catch(() => { if (current) set(undefined); });
    }
    read();
    window.addEventListener("focus", read);
    const timer = setInterval(() => { if (!document.hidden) read(); }, 15000);
    return () => { current = false; window.removeEventListener("focus", read); clearInterval(timer); };
  }, [editing, busy]);
  async function change(input: object) {
    wait(true); fail(false);
    try { set(await api<LocalInfo>("sharing", input)); }
    catch { fail(true); }
    finally { wait(false); }
  }
  const ready = data?.automatic || data?.bindings.some(b => b.status === "active" || b.status === "paused");
  return <div className="share-control">
    {ready && data ? <>
      <Switch data={data} busy={busy} update={change} />
      <button aria-label="共有設定" title="共有設定" onClick={settings}><SlidersHorizontal /></button>
    </> : <button onClick={settings}><CloudOff />{data?.enabled ? "共有 オフ" : embedded ? "共有を確認" : "共有設定"}<SlidersHorizontal /></button>}
    {(error || (data?.enabled && (data.message || data.issues?.length || data.bindings.some(b => b.status === "blocked" && b.warning !== "この PC のみ")))) &&
      <button className="share-error" onClick={settings}>{error ? "変更を確認できません" : "共有設定を確認"}</button>}
  </div>;
}

export function Sharing({ projects }: { projects: Project[] }) {
  const [data, set] = useState<LocalInfo>();
  const [desktop, create] = useState(false);
  const [logon, start] = useState(false);
  const [project, choose] = useState("");
  const [extra, setExtra] = useState<Option[]>([]);
  const valid = options.safeParse(extra).success;
  const [allow, change] = useState<Field[]>([]);
  const [error, fail] = useState("");
  const [removing, remove] = useState("");
  const [busy, wait] = useState(false);
  async function update(input?: object) {
    wait(true); fail("");
    try { set(await api<LocalInfo>("sharing", input)); }
    catch { fail("共有設定を更新できません。保存先と登録状態を確認してください。"); }
    finally { wait(false); }
  }
  useEffect(() => { void update(); }, []);
  useEffect(() => {
    if (!data?.completing || busy) return;
    const retry = setTimeout(() => { void update(); }, 3000);
    return () => clearTimeout(retry);
  }, [data?.completing, busy]);
  const candidates = projects.filter(p => !p.localOnly && !data?.excluded?.includes(p.id) && !data?.bindings.some(b => b.project === p.id));
  const paused = data?.bindings.some(b => b.status === "paused");
  return <section className="sharing">
    <p>この PC から本人用の Firebase に送るプロジェクトと項目を選びます。</p>
    {error && <p role="alert">{error}</p>}
    {data?.message && <p className="warning">{data.message}</p>}
    {data?.enabled && <>
      {data.completing && <p role="status">登録結果を確認しています。通信が戻ると同じ登録を再開します。</p>}
      {embedded && !data.automatic && !data.completing && <article>
        <h3>監視中のプロジェクトを自動共有</h3>
        <p>新規対象 {candidates.length} 件　{candidates.map(p => p.name).join("、")}</p>
        <p>今後の追加分も対象です。表示名、機能名、ブランチ、比較先、稼働・待ち、段階、検証結果、Git 判定と件数、所在、最終活動と今後の推移を共有します。既存の許可と一時停止は維持します。</p>
        <p>秘密を完全には検出できません。ソース、メモ、パス、リモート URL は対象外です。</p>
        {permitLabel ? <p>ログオン時の起動は Windows の通知領域で変更できます。</p> :
        <div className="share-fields">
          <label><input type="checkbox" checked={desktop} onChange={e => create(e.target.checked)} />デスクトップにショートカットを作成</label>
          <label><input type="checkbox" checked={logon} onChange={e => start(e.target.checked)} />Windows ログオン時にボードを起動</label>
        </div>}
        <button className="primary" disabled={busy} onClick={async () => {
          wait(true); fail("");
          try {
            await enroll();
            await update();
            if (!permitLabel && (desktop || logon)) await api("shortcuts", { desktop, logon });
          }
          catch (e) {
            const latest = await api<LocalInfo>("sharing").catch(() => undefined);
            if (latest) set(latest);
            if (!latest?.completing) fail((e as Error).message);
          }
          finally { wait(false); }
        }}>この PC で自動共有を使う</button>
      </article>}
      {data.automatic && <strong>自動共有を設定済み</strong>}
      {embedded && <details><summary>プロジェクトごとの除外・再開</summary>
        {projects.map(p => {
          const excluded = data.excluded?.includes(p.id);
          return <p key={p.id}>{p.name}　{p.localOnly ? "この PC のみ（登録済みタブで変更）" :
            <button disabled={busy || p.id.startsWith("repo_pending_")} onClick={() =>
              update({ kind: excluded ? "include" : "exclude", project: p.id })}>
              {excluded ? "自動共有の対象に戻す" : "この PC のみ"}</button>}</p>;
        })}
      </details>}
      {data.issues?.map(issue => <div key={issue.project} className="warning">
        {projects.find(p => p.id === issue.project)?.name}　{issue.warning}
        {issue.warning === "接続先が変わりました" && <>
          <button disabled={busy} onClick={() => update({ kind: "renamed", project: issue.project })}>改名として続ける</button>
          <button disabled={busy} onClick={() => update({ kind: "separate", project: issue.project })}>別プロジェクトにする</button>
        </>}
      </div>)}
      {(data.automatic || paused || data.bindings.some(b => b.status === "active")) && <>
        <Switch data={data} busy={busy} update={update} />
        <p>設定は次回の起動にも引き継ぎます。オンの間は、ブラウザを閉じてもこの PC でボードが動いている限り送信が続きます。</p>
        <p>オフにするとこの PC からの更新を止めます。共有済みのデータは残ります。オンに戻すと、オフ中の変更も含め、許可した現在の状態や Git 履歴を共有します。</p>
      </>}
      {embedded && <button className="secondary" onClick={() => notifyHost("manage")}>登録と通知の管理画面を開く</button>}
      {data.bindings.map(b => <div key={b.slot}>
        <strong>{projects.find(p => p.id === b.project)?.name}　{b.slot.slice(0, 8)}</strong>
        <p>{{ waiting: "登録待ち", active: b.last ? "共有中" : "同期待ち", paused: "共有オフ", retiring: "クラウドの解除待ち", blocked: "送信停止" }[b.status]}
          {b.warning}　除外 {b.omitted} 件</p>
        {b.status === "waiting" && <button className="primary" disabled={busy}
          onClick={() => update({ kind: "start", slot: b.slot })}>管理画面で許可済み・{paused ? "オフのまま登録" : "送信開始"}</button>}
        {b.status !== "retiring" && (removing !== b.slot ?
          <button className="link" disabled={busy} onClick={() => remove(b.slot)}>共有を解除</button> :
          <div><p className="warning">共有オフでも、この枠のデータと履歴の削除を Firebase に依頼します。元に戻せません。</p>
            <button className="secondary" disabled={busy} onClick={() => remove("")}>キャンセル</button>
            <button className="danger" disabled={busy} onClick={() => {
              remove(""); void update({ kind: "stop", slot: b.slot });
            }}>解除して削除</button></div>)}
      </div>)}
      {!data.automatic && !data.completing && <>
      {data.pending && <label>管理画面に貼り付ける登録情報
        <textarea readOnly rows={5} onFocus={e => e.currentTarget.select()} value={JSON.stringify(data.pending)} />
      </label>}
      <label>共有するプロジェクト<select value={project} disabled={busy} onChange={e => {
        choose(e.target.value); change([]); setExtra([]); void update();
      }}><option value="">選択してください</option>{candidates
        .map(p => <option key={p.id} value={p.id}>{p.name}</option>)}</select></label>
      <p>基本項目は別 ID、稼働、段階、検証結果、Git 判定と件数、所在、時刻です。秘密の自動検出には限界があります。任意項目は今後の変更も共有します。</p>
      <div className="share-fields">{(Object.keys(fieldLabels) as Field[]).map(k => <label key={k}>
        <input type="checkbox" checked={allow.includes(k)} disabled={busy} onChange={e => {
          change(e.target.checked ? [...allow, k] : allow.filter(v => v !== k)); void update();
        }} />{fieldLabels[k]}</label>)}</div>
      <p>追加共有（v2）　時系列と Git の保存は最長30日。許可の変更には旧枠の解除と保存済みデータの削除が必要です。</p>
      <div className="share-fields">{(Object.keys(optionLabels) as Option[]).map(k => <label key={k}>
        <input type="checkbox" checked={extra.includes(k)} disabled={busy} onChange={e => {
          setExtra(e.target.checked ? [...extra, k] : extra.filter(v => v !== k)); void update();
        }} />{optionLabels[k]}</label>)}</div>
      {!valid && <p role="alert">Git の追加項目には履歴の許可が必要です。参照名には全体の履歴も選択してください。</p>}
      <button className="secondary" disabled={busy || !project || !valid}
        onClick={() => update({ kind: "preview", project, allow, options: extra })}>送信内容を確認</button>
      {data.preview && <>
        <label>送信例 · {data.preview.rows.length} 行 · 除外 {data.preview.omitted} 件
          <textarea readOnly rows={7} value={JSON.stringify(data.preview.details ? { rows: data.preview.rows, details: data.preview.details } : data.preview.rows, null, 2)} />
        </label>
        {extra.includes("timeline") && <p>時系列には共有開始時の表示内容と以降の変化を保存します。</p>}
        {extra.some(k => k.endsWith("Graph")) && <p>Git の各ページには既存の履歴も含め、別 ID・親の順番・日時を送ります。
          上の例は現在の一覧です。履歴の対象は {extra.filter(k => k.endsWith("Graph")).map(k => optionLabels[k]).join("、")}。
          追加項目は {extra.filter(k => ["subject", "oid", "author", "refs"].includes(k)).map(k => optionLabels[k]).join("、") || "なし"}。
          履歴の除外件数は取得時に確認できます。</p>}
        <button className="primary" disabled={busy} onClick={() => {
          void update({ kind: "prepare", project, allow, options: extra }); choose(""); change([]); setExtra([]);
        }}>登録情報を作る</button>
      </>}
      </>}
      <button className="link" disabled={busy} onClick={() => update()}>状態を更新</button>
    </>}
  </section>;
}
