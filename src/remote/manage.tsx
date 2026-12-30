import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { onAuthStateChanged, type User } from "firebase/auth";
import { auth, login, renew, logout } from "./client.ts";
import { exchange, clear, request } from "./manage-client.ts";
import { Accounts, Migration, usePersonal } from "./Personal.tsx";
import type { PersonalInfo } from "../cloud-contract/personal.ts";
import { Connections } from "./Connections.tsx";
import { Viewers } from "./Viewers.tsx";
import { stopListening } from "./messaging.ts";
import { Push, usePush } from "./Push.tsx";
import { refresh, useAccess, useData } from "./data.ts";
import { History } from "./History.tsx";
import "./style.css";

function Settings({ admin, info, recovery }: { admin: string; info: PersonalInfo | undefined; recovery: boolean }) {
  const { view, error } = useData();
  usePush(!!view);
  const [notice, open] = useState("");
  if (!view) return <p>{error || "取得中…"}</p>;
  return <>
    {info?.personal ? <Accounts info={info} data={view.summary} recovery={recovery} /> :
      <><Viewers admin={admin} /><Connections data={view.summary} refresh={refresh} /></>}
    <Push data={view.summary} />
    <History id={notice} version={view.summary.now} open={open} rows={[]} jump={() => {}}
      read={id => request("notices/read", { id }).then(() => { refresh(); })} />
  </>;
}
function Manage() {
  const [user, set] = useState<User | null>();
  const role = useAccess(user?.uid);
  const info = usePersonal(role === "admin");
  const [until, expires] = useState(0);
  const [error, warn] = useState("");
  const [busy, wait] = useState(false);
  function end() { stopListening(); clear(); expires(0); }
  useEffect(() => onAuthStateChanged(auth, account => { end(); warn(""); set(account); }), []);
  useEffect(() => {
    if (!until) return;
    const timeout = setTimeout(end, Math.max(0, until - Date.now()));
    window.addEventListener("pagehide", end);
    return () => { clearTimeout(timeout); window.removeEventListener("pagehide", end); };
  }, [until]);
  return <main className="stack">
    <div className="line"><h1>共有管理</h1>{!!until && <button onClick={end}>管理を終了</button>}</div>
    {user === null && <button onClick={() => login().catch(() => warn("ログインできませんでした。"))}>Google でログイン</button>}
    {user && !role && <p>権限を確認中…</p>}
    {role === "error" && <p role="alert">権限を確認できません。再読み込みしてください。</p>}
    {(role === "viewer" || role === "denied") &&
      <p>共有管理は管理者専用です。管理者の Google アカウントでログインしてください。</p>}
    {user && role === "admin" && !until && info && !info.personal && <Migration info={info} />}
    {user && role === "admin" && (until || info?.personal) &&
      <Settings key={user.uid + until} admin={user.email ?? "現在のアカウント"} info={info} recovery={!!until} />}
    {user && role === "admin" && !until && (!info?.personal || info.owner) && <>
      <h2>{info?.personal ? "全端末紛失時の復旧" : "従来の共有管理"}</h2>
      <form onSubmit={async e => {
        e.preventDefault();
        const code = String(new FormData(e.currentTarget).get("code")).trim();
        e.currentTarget.reset();
        wait(true); warn("");
        try { await renew(); expires(await exchange(code)); }
        catch { warn("本人確認と引換コードを確認してください。期限は5分、使用は1回限りです。"); }
        finally { wait(false); }
      }}>
        <label>管理用の引換コード<input name="code" type="password" autoComplete="off" required /></label>
        <button className="primary" disabled={busy}>再認証して管理を開始</button>
      </form></>}
    {error && <p role="alert">{error}</p>}
    {user && <button onClick={() => { end(); void logout(); }}>ログアウト</button>}
    <a href="/">閲覧画面へ</a>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Manage />);
