import { optionLabels, options, type Option } from "../cloud-contract/view.ts";
import { useEffect, useState } from "react";
import type { Project } from "../board/model.ts";
import type { LocalInfo } from "../cloud/local.ts";
import type { Field } from "../cloud-contract/sync.ts";
import { fieldLabels } from "../cloud-contract/labels.ts";
import { api } from "./api.ts";

export function Sharing({ projects }: { projects: Project[] }) {
  const [data, set] = useState<LocalInfo>();
  const [project, choose] = useState("");
  const [extra, setExtra] = useState<Option[]>([]);
  const valid = options.safeParse(extra).success;
  const [allow, change] = useState<Field[]>([]);
  const [error, fail] = useState("");
  const [busy, wait] = useState(false);
  async function update(input?: object) {
    wait(true); fail("");
    try { set(await api<LocalInfo>("sharing", input)); }
    catch { fail("共有設定を更新できません。保存先と登録状態を確認してください。"); }
    finally { wait(false); }
  }
  useEffect(() => { void update(); }, []);
  return <section className="sharing">
    <p>共有先は本人用の Firebase です。監視中のプロジェクトごとに許可します。</p>
    {error && <p role="alert">{error}</p>}
    {data?.message && <p className="warning">{data.message}</p>}
    {data?.enabled && <>
      {data.bindings.map(b => <div key={b.slot}>
        <strong>{projects.find(p => p.id === b.project)?.name}　{b.slot.slice(0, 8)}</strong>
        <p>{{ waiting: "登録待ち", active: "共有中", retiring: "クラウドの解除待ち", blocked: "送信停止" }[b.status]}
          {b.warning}　除外 {b.omitted} 件</p>
        {b.status === "waiting" && <button className="primary" disabled={busy}
          onClick={() => update({ kind: "start", slot: b.slot })}>管理画面で許可済み・送信開始</button>}
        {b.status !== "retiring" && <button className="danger" disabled={busy}
          onClick={() => confirm("この枠の共有データと履歴を削除しますか？") && update({ kind: "stop", slot: b.slot })}>共有を解除</button>}
      </div>)}
      {data.pending && <label>管理画面に貼り付ける登録情報
        <textarea readOnly rows={5} onFocus={e => e.currentTarget.select()} value={JSON.stringify(data.pending)} />
      </label>}
      <label>共有するプロジェクト<select value={project} disabled={busy} onChange={e => {
        choose(e.target.value); change([]); setExtra([]); void update();
      }}><option value="">選択してください</option>{projects.filter(p => !data.bindings.some(b => b.project === p.id))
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
      <button className="link" disabled={busy} onClick={() => update()}>状態を更新</button>
    </>}
  </section>;
}
