import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { onAuthStateChanged, type User } from "firebase/auth";
import { auth, login, renew, logout } from "./client.ts";
import { exchange, clear, request } from "./manage-client.ts";
import { Connections } from "./Connections.tsx";
import { stopListening } from "./messaging.ts";
import { Push, usePush } from "./Push.tsx";
import { refresh, useData } from "./data.ts";
import { History } from "./History.tsx";
import "./style.css";

function Settings() {
  const { view, error } = useData();
  usePush(!!view);
  const [notice, open] = useState("");
  if (!view) return <p>{error || "取得中…"}</p>;
  return <>
    <Connections data={view.summary} refresh={refresh} />
    <Push data={view.summary} />
    <History id={notice} version={view.summary.now} open={open} rows={[]} jump={() => {}}
      read={id => request("notices/read", { id }).then(() => { refresh(); })} />
  </>;
}
function Manage() {
  const [user, set] = useState<User | null>();
  const [until, expires] = useState(0);
  const [error, warn] = useState("");
  const [busy, wait] = useState(false);
  function end() { stopListening(); clear(); expires(0); }
  useEffect(() => onAuthStateChanged(auth, account => { end(); set(account); }), []);
  useEffect(() => {
    if (!until) return;
    const timeout = setTimeout(end, Math.max(0, until - Date.now()));
    window.addEventListener("pagehide", end);
    return () => { clearTimeout(timeout); window.removeEventListener("pagehide", end); };
  }, [until]);
  return <main className="stack">
    <h1>共有管理</h1>
    {until ? <><button onClick={end}>管理を終了</button><Settings /></> :
      user ? <form onSubmit={async e => {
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
      </form> : <button onClick={() => login().catch(() => warn("ログインできませんでした。"))}>Google でログイン</button>}
    {error && <p role="alert">{error}</p>}
    {user && <button onClick={() => { end(); void logout(); }}>ログアウト</button>}
    <a href="/">閲覧画面へ</a>
  </main>;
}
createRoot(document.getElementById("root")!).render(<Manage />);
