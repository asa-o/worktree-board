import { useEffect, useState } from "react";
import { titles } from "../cloud-contract/notices.ts";
import type { Summary } from "../cloud-contract/owner.ts";
import { defaults, list, type Preferences } from "../cloud-contract/push.ts";
import { request } from "./manage-client.ts";
import { ApiError } from "./client.ts";
import { current, message } from "./notification-client.ts";
import { available, connect, disable, stopListening } from "./messaging.ts";
import { refresh } from "./data.ts";

export function Push({ data }: { data: Summary }) {
  const [devices, set] = useState<ReturnType<typeof list.parse>>();
  const [info, note] = useState("");
  const [support, ready] = useState(false);
  const [name, edit] = useState("");
  const [busy, wait] = useState(false);
  useEffect(() => {
    let active = true;
    void available().then(ok => { if (active) ready(ok); });
    void request("subscriptions").then(result => {
      if (active) set(list.parse(result));
    }).catch(() => { if (active) note("通知設定を確認できません。"); });
    return () => { active = false; };
  }, [data.now]);
  async function action(work: () => Promise<unknown>, result = "更新しました。") {
    wait(true);
    try { await work(); note(result); refresh(); }
    catch (e) { note(e instanceof ApiError ? e.message : "通知の許可と接続を確認してください。"); }
    finally { wait(false); }
  }
  const own = current();
  return <section className="stack">
    <h2>スマホ通知</h2>
    <p>ロック画面には確認を促す固定文だけを表示します。通知がなくても履歴は読めます。</p>
    {!devices?.enabled && <p>サーバーの配信は停止中です。</p>}
    {!support ? <p>この環境では Web Push を利用できません。</p> :
      Notification.permission === "denied" ? <p>ブラウザの設定で通知が拒否されています。</p> :
      !own && <form onSubmit={e => {
        e.preventDefault();
        void action(async () => {
          if (await Notification.requestPermission() !== "granted") throw new Error();
          await connect(name);
        });
      }}>
        <label>この端末の別名<input maxLength={40} required value={name} onChange={e => edit(e.target.value)} /></label>
        <button className="primary" disabled={busy}>この端末で通知を受け取る</button>
      </form>}
    {message() && <><p role="alert">{message()}</p>
      <button onClick={() => action(() => disable(localStorage.getItem("board.removal")!))}>解除を再試行</button></>}
    <p role="status">{info}</p>
    {devices?.items.map(item => <article key={item.id}>
      <h3>{item.name}{item.id === own?.id && " · この端末"}</h3>
      <small>最終登録　{new Date(item.updatedAt).toLocaleString()}</small>
      <details><summary>通知する種類・対象と休止時間</summary>
        <form onSubmit={e => {
          e.preventDefault();
          const values = new FormData(e.currentTarget);
          const start = String(values.get("start")), end = String(values.get("end"));
          const settings: Preferences = { devices: values.getAll("devices").map(String), groups: values.getAll("groups").map(String),
            kinds: values.getAll("kinds") as Preferences["kinds"],
            quiet: start && end ? { start, end, zone: String(values.get("zone")) } : null };
          void action(() => request("subscriptions", { action: "settings", id: item.id, name: values.get("name"), settings }));
        }}>
          <label>別名<input required name="name" defaultValue={item.name} maxLength={40} /></label>
          <fieldset><legend>種類</legend>
            {Object.entries(titles).filter(([k]) => k !== "test").map(([k, title]) =>
              <label key={k}><input type="checkbox" name="kinds" value={k}
                defaultChecked={item.settings.kinds.some(v => v === k)} />{title}{defaults.kinds.some(v => v === k) && " · 標準"}</label>)}
          </fieldset>
          <fieldset><legend>PC · 未指定で全台</legend>
            {data.devices.map(d => <label key={d.deviceId}><input type="checkbox" name="devices" value={d.deviceId}
              defaultChecked={item.settings.devices.includes(d.deviceId)} />{d.name}</label>)}
          </fieldset>
          <fieldset><legend>プロジェクト · 未指定ですべて</legend>
            {data.groups.map(g => <label key={g.groupId}><input type="checkbox" name="groups" value={g.groupId}
              defaultChecked={item.settings.groups.includes(g.groupId)} />{g.name}</label>)}
          </fieldset>
          <p>両方の時刻を設定すると通知を休止します。日付をまたいで指定できます。</p>
          <label>休止開始<input type="time" name="start" defaultValue={item.settings.quiet?.start} /></label>
          <label>再開<input type="time" name="end" defaultValue={item.settings.quiet?.end} /></label>
          <label>タイムゾーン<input name="zone" defaultValue={item.settings.quiet?.zone ?? Intl.DateTimeFormat().resolvedOptions().timeZone} /></label>
          <button disabled={busy}>通知設定を保存</button>
        </form>
      </details>
      <button disabled={busy || !devices.enabled}
        onClick={() => action(() => request("subscriptions/test", { id: item.id }), "テスト通知を受け付けました。届いたか確認してください。")}>テスト通知</button>
      <button disabled={busy} className="danger" onClick={() => confirm("この通知先を解除しますか？") &&
        action(() => disable(item.id))}>通知先を解除</button>
    </article>)}
  </section>;
}

export function usePush(active: boolean) {
  const [banner, set] = useState("");
  useEffect(() => {
    if (!active) return;
    const onNotice = (event: Event) => set((event as CustomEvent<string>).detail);
    const check = () => {
      const id = current()?.id;
      if (id && "Notification" in window && Notification.permission !== "granted") void disable(id).catch(() => {});
    };
    window.addEventListener("focus", check);
    window.addEventListener("board-notice", onNotice);
    void connect().catch(check);
    return () => {
      stopListening();
      window.removeEventListener("focus", check);
      window.removeEventListener("board-notice", onNotice);
    };
  }, [active]);
  return { banner, clear: () => set("") };
}
