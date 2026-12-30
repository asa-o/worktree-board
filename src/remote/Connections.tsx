import { optionLabels, registration2 } from "../cloud-contract/view.ts";
import { request } from "./manage-client.ts";
import { useState } from "react";
import { registration } from "../cloud-contract/sync.ts";
import { fieldLabels } from "../cloud-contract/labels.ts";
import { type Summary } from "../cloud-contract/owner.ts";
import { ApiError } from "./client.ts";
import { healthLabels } from "./data.ts";

export function Connections({ data, refresh }: { data: Summary; refresh: () => void }) {
  const [text, edit] = useState("");
  const [message, note] = useState("");
  const [busy, wait] = useState(false);
  const parse = () => { try { return registration.safeParse(JSON.parse(text)).data ?? registration2.safeParse(JSON.parse(text)).data; } catch { return; } };
  const p = parse();
  const pc = data.devices.find(d => d.deviceId === p?.deviceId);
  async function run(action: () => Promise<unknown>) {
    wait(true);
    try { await action(); note("更新しました。"); refresh(); }
    catch (e) { note(e instanceof ApiError ? e.message : "操作を完了できませんでした。"); }
    finally { wait(false); }
  }
  return <section className="stack">
    <h2>接続と設定</h2>
    <p>登録や解除には5分以内の本人確認が必要です。</p>
    <p role="status">{message}</p>
    {data.deleting.length > 0 && <p>共有データを削除中 · {data.deleting.length} 件</p>}
    {data.devices.map(d => <article key={d.deviceId}>
      <h3>{d.name}</h3><p>最終通信　{d.lastSeen ? new Date(d.lastSeen).toLocaleString() : "接続待ち"}</p>
      {Object.entries(d.slots).map(([slotId, s]) => <div className="line" key={slotId}>
        <span>{data.groups.find(g => g.groupId === s.groupId)?.name} · {slotId.slice(0, 8)}
          <small>{healthLabels[s.health]}　{s.receivedAt && new Date(s.receivedAt).toLocaleString()}</small></span>
        <button disabled={busy} onClick={() => confirm("この共有枠の状態、進捗・Git 履歴、通知を削除しますか？") &&
          run(() => request("revoke", { deviceId: d.deviceId, slotId }))}>枠を解除</button>
      </div>)}
      <button className="danger" disabled={busy} onClick={() => confirm("この PC の全共有データを削除しますか？") &&
        run(() => request("revoke", { deviceId: d.deviceId }))}>PC を解除</button>
    </article>)}
    <form onSubmit={e => {
      e.preventDefault();
      const form = e.currentTarget;
      void run(async () => { await request("groups", Object.fromEntries(new FormData(form))); form.reset(); });
    }}>
      <label>共通プロジェクトの別名<input name="name" required maxLength={40} /></label>
      <button disabled={busy}>プロジェクトを作る</button>
    </form>
    <form onSubmit={e => {
      e.preventDefault();
      if (!p) return;
      const { name, ...groups } = Object.fromEntries(new FormData(e.currentTarget));
      void run(async () => {
        await request((p.v === 2 ? "v2/" : "") + (pc ? "slots" : "devices"), { name: pc?.name ?? name, groups, registration: p });
        edit("");
      });
    }}>
      <label>PC の登録情報<textarea rows={4} placeholder="ローカル画面の「共有」から貼り付け" value={text}
        onChange={e => edit(e.target.value)} maxLength={8000} /></label>
      {text && !p && <p>登録情報の形式を確認してください。</p>}
      {p && <>
        {pc ? <h3>{pc.name} に追加</h3> : <label>PC の別名<input required maxLength={40} name="name" /></label>}
        {p.slots.map(s => <label key={s.slotId}>枠 {s.slotId.slice(0, 8)} · 基本項目
          {s.fields.map(k => " ＋ " + fieldLabels[k])}
          {"options" in s && <span>{s.options.map(k => optionLabels[k]).join("・")}<br />
            現在 {s.rows} 行・除外 {s.omitted} 件。今後の更新にも適用し、履歴は最長30日間保持。再共有時は旧枠を解除し、削除完了後に登録してください。</span>}
          <select required name={s.slotId} defaultValue="">
            <option value="">対応するプロジェクトを選択</option>
            {data.groups.map(g => <option key={g.groupId} value={g.groupId}>{g.name}</option>)}
          </select></label>)}
        <button className="primary" disabled={busy}>照合して共有を許可</button>
      </>}
    </form>
  </section>;
}
