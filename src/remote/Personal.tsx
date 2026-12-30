import { useEffect, useState } from "react";
import { initializeApp, deleteApp } from "firebase/app";
import { connectAuthEmulator, GoogleAuthProvider, inMemoryPersistence, initializeAuth, browserPopupRedirectResolver, signInWithPopup } from "firebase/auth";
import { id } from "../cloud-contract/sync.ts";
import { personalInfo, type Action, type PersonalInfo } from "../cloud-contract/personal.ts";
import type { Summary } from "../cloud-contract/owner.ts";
import { fetchOwner, recent, settings, testing } from "./client.ts";
import { request } from "./manage-client.ts";
import { refresh } from "./data.ts";

async function additional() {
  const app = initializeApp(settings, crypto.randomUUID());
  try {
    const other = initializeAuth(app, { persistence: inMemoryPersistence, popupRedirectResolver: browserPopupRedirectResolver });
    if (testing) connectAuthEmulator(other, "http://127.0.0.1:19099", { disableWarnings: true });
    const result = await signInWithPopup(other, new GoogleAuthProvider().setCustomParameters({ prompt: "select_account" }));
    if (!confirm(result.user.email + " を本人として追加します。全プロジェクトの閲覧と管理を許可しますか？")) throw new Error();
    return await result.user.getIdToken();
  } finally { await deleteApp(app); }
}

function proof(ticket: string) {
  const opener = window.opener;
  if (!opener) throw new Error();
  return new Promise<void>((resolve, reject) => {
    const end = (ok: boolean) => {
      clearTimeout(timer);
      window.removeEventListener("message", receive);
      if (ok) resolve(); else reject();
    };
    function receive(e: MessageEvent) {
      if (e.origin === location.origin && e.source === opener && e.data?.ticket === ticket && e.data?.board === "proved") end(e.data.ok === true);
    }
    const timer = setTimeout(() => end(false), 15000);
    window.addEventListener("message", receive);
    opener.postMessage({ board: "prove", ticket }, location.origin);
  });
}

export function usePersonal(enabled: boolean) {
  const [info, show] = useState<PersonalInfo>();
  useEffect(() => {
    let active = true;
    show(undefined);
    if (enabled) void fetchOwner("personal").then(value => {
      if (active) show(personalInfo.parse(value));
    }).catch(() => {});
    return () => { active = false; };
  }, [enabled]);
  return info;
}

export function Migration({ info }: { info: PersonalInfo }) {
  const [error, failed] = useState(false);
  return <article className="stack">
    <h2>個人用ボードに移行</h2>
    <p>本人の Google アカウントで通知を設定し、各 PC で自動共有を選べます。現在の共有内容は維持します。</p>
    {info.legacy.length > 0 && <>
      <p>次の閲覧許可をすべて取り消します。本人のアカウントは PC を接続してから別途ログインして追加してください。</p>
      <ul>{info.legacy.map(v => <li key={v.id}>{v.email}（{v.linked ? "利用済み" : "未使用"}）</li>)}</ul>
    </>}
    <button className="primary" onClick={async () => {
      if (!confirm("閲覧許可 " + info.legacy.length + " 件を取り消し、個人用に移行しますか？")) return;
      try {
        await recent();
        await fetchOwner("personal/migrate", { remove: info.legacy.map(v => v.id) });
        location.reload();
      } catch { failed(true); }
    }}>Google で確認して移行</button>
    {error && <p role="alert">移行できません。本人確認と最新の許可一覧を確認してください。</p>}
  </article>;
}

export function Accounts({ info, data, recovery }: { info: PersonalInfo; data: Summary; recovery: boolean }) {
  const [error, failed] = useState(false);
  const [busy, wait] = useState(false);
  async function run(change: Action) {
    wait(true); failed(false);
    try {
      await recent();
      const ticket = id.parse((await fetchOwner("personal/begin", change) as { ticket: string }).ticket);
      if (!recovery) await proof(ticket);
      const token = change.kind === "add" ? await additional() : undefined;
      await (recovery ? request : fetchOwner)("personal/finish", { ticket, token });
      refresh();
      location.reload();
    } catch { failed(true); }
    finally { wait(false); }
  }
  return <article className="stack">
    <h2>本人アカウントと接続済み PC</h2>
    <p>所有者は固定です。{recovery ? "復旧中は解除と失効だけができます。" : "変更は登録済み PC のボードから共有管理を開いて行ってください。"}</p>
    {error && <p role="alert">変更できません。PC の接続と Google の本人確認を確認してください。</p>}
    {info.accounts.map(a => <div key={a.id}>
      <p>{a.email}　PC {a.devices.join("、") || "なし"}　通知先 {a.notifications.join("、") || "なし"}</p>
      <button disabled={busy} onClick={() => confirm(a.email + " と関連する PC・通知先を失効しますか？") &&
        run({ kind: "remove", id: a.id })}>本人から解除</button>
    </div>)}
    {!recovery && <button disabled={busy} onClick={() => run({ kind: "add" })}>自分の Google アカウントを追加</button>}
    {!recovery && <details><summary>自動共有に項目を追加</summary>
      <p>全 PC の現在と今後の自動登録に適用します。手動登録と除外設定は維持します。</p>
      {(["text", "history"] as const).map(field => {
        const label = field === "text" ? "次の作業と検証詳細" : "Git ツリーと既存の履歴・件名・作者・参照・コミット ID";
        return <button key={field} disabled={busy || info.extra.includes(field)} onClick={() =>
          confirm(label + " を全 PC の自動共有に追加しますか？ 今後の自動登録にも適用されます。追加後は標準の項目だけに戻せません。") &&
          run({ kind: "extend", field })}>{label} {info.extra.includes(field) ? "許可済み" : "を追加"}</button>;
      })}
    </details>}
    {info.unknown.length > 0 && <p>旧登録で帰属不明（自動失効の対象外）　{info.unknown.join("、")}</p>}
    {data.devices.map(d => <div key={d.deviceId} className="line">
      <strong>{d.name}</strong>
      {!recovery && <details><summary>同じプロジェクトにまとめる・分ける</summary>
        <p>表示だけを変更します。履歴と元の関連付けは残ります。</p>
        {Object.entries(d.slots).map(([slotId, slot]) => <label key={slotId}>
          {data.groups.find(g => g.groupId === slot.groupId)?.name}（{slotId.slice(0, 8)}）
          <select disabled={busy} value="" onChange={e => {
            const group = e.target.value;
            if (group && confirm("この枠の一覧での表示先を変更しますか？")) void run({ kind: "link", deviceId: d.deviceId, slotId, group });
          }}>
            <option value="">表示先を変更</option>
            <option value="reset">自動判定に戻す</option>
            <option value="separate">独立させる</option>
            {data.groups.map(g => <option key={g.groupId} value={g.groupId}>{g.name}</option>)}
          </select>
        </label>)}
      </details>}
      {!recovery && <button disabled={busy} onClick={() => {
        const name = prompt("PC の表示名", d.name)?.trim();
        if (name) void run({ kind: "rename", deviceId: d.deviceId, name });
      }}>名前を変更</button>}
      <button disabled={busy} onClick={() => confirm(d.name + " の接続を解除し、送信を停止しますか？ 履歴は削除しません。") &&
        run({ kind: "disable", deviceId: d.deviceId })}>PC を失効</button>
      {!recovery && <button disabled={busy} onClick={() => confirm(d.name + " の共有履歴と通知をすべて削除し、接続を解除しますか？") &&
        run({ kind: "erase", deviceId: d.deviceId })}>履歴ごと削除</button>}
    </div>)}
  </article>;
}
