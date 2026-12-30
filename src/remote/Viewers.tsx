import { useEffect, useState } from "react";
import { RefreshCw, ShieldCheck, UserPlus } from "lucide-react";
import { viewerEmail, viewerLimit, viewerList, type EditViewer, type Viewer } from "../cloud-contract/viewers.ts";
import { ApiError } from "./client.ts";
import { request } from "./manage-client.ts";

export function Viewers({ admin }: { admin: string }) {
  const [list, set] = useState<Viewer[]>();
  const [email, edit] = useState("");
  const [busy, wait] = useState(true);
  const [error, warn] = useState("");
  const [message, note] = useState("");
  async function update(change?: EditViewer) {
    wait(true); warn(""); note("");
    try {
      set(viewerList.parse(await request("viewers", change)));
      if (change?.action === "add") { edit(""); note("閲覧を許可しました。"); }
      if (change?.action === "remove") note("閲覧の許可を取り消しました。");
    } catch (e) {
      if (e instanceof ApiError && e.code === 409) {
        warn("登録済みか、許可一覧が更新されています。一覧を再取得してください。");
      } else {
        if (e instanceof ApiError && [401, 403, 428].includes(e.code)) set(undefined);
        warn(e instanceof ApiError ? e.message : "一覧を確認できません。再取得してください。");
      }
    } finally { wait(false); }
  }
  useEffect(() => { void update(); }, []);
  const full = list?.length === viewerLimit;
  return <article className="viewers" aria-labelledby="viewers-title">
    <div className="line">
      <h2 id="viewers-title">許可アカウント</h2>
      <button disabled={busy} onClick={() => update()}><RefreshCw /> 一覧を再取得</button>
    </div>
    <div className="admin"><b><ShieldCheck /> 管理者</b> <span>{admin}</span></div>
    <p>全 PC の共有データと通知履歴を閲覧できます。設定の変更は管理者専用です。</p>
    <form onSubmit={e => {
      e.preventDefault();
      const value = viewerEmail.safeParse(email).data;
      if (!value || value === admin.toLowerCase()) {
        note(""); warn(!value ? "メールアドレスを確認してください。" : "管理者は追加する必要がありません。"); return;
      }
      if (list?.some(item => item.email === value)) { note(""); warn("すでに許可されています。"); return; }
      if (confirm(value + " に全 PC の共有データの閲覧を許可しますか？")) void update({ action: "add", email: value });
    }}>
      <label htmlFor="viewer-email">Google アカウントのメールアドレス</label>
      <div className="line">
        <input type="email" id="viewer-email" value={email} onChange={e => edit(e.target.value)} maxLength={254}
          required autoComplete="off" placeholder="name@example.com" disabled={busy || full || !list} />
        <button className="primary" disabled={busy || full || !list}><UserPlus /> 追加</button>
      </div>
    </form>
    {error && <p role="alert">{error}</p>}
    <p role="status">{busy ? "確認中…" : message}</p>
    {list && <>
      <h3>閲覧を許可したアカウント <small>{list.length} / {viewerLimit}</small></h3>
      {!list.length && <p>現在は管理者だけが閲覧できます。</p>}
      {full && <p>上限に達しました。追加するには不要な許可を削除してください。</p>}
      {!!list.length && <div className="accounts">
        {list.map(item => <div className="line viewer" key={item.id}>
          <span>{item.email}<small>{item.linked ? "確認済み" : "初回ログイン待ち"}</small></span>
          <button className="danger" disabled={busy} aria-label={item.email + " の許可を削除"} onClick={() => {
            if (confirm(item.email + " の閲覧許可を削除しますか？ 共有データと PC の登録は残ります。")) {
              void update({ action: "remove", id: item.id });
            }
          }}>削除</button>
        </div>)}
      </div>}
    </>}
  </article>;
}
