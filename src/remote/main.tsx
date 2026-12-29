import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { onAuthStateChanged, type User } from "firebase/auth";
import { summary, type Summary } from "../cloud-contract/owner.ts";
import { ApiError, auth, login, logout, request } from "./client.ts";
import { Connections } from "./Connections.tsx";
import "./style.css";

function Board() {
  const [data, set] = useState<Summary>();
  const [error, fail] = useState("");
  const [version, refresh] = useState(0);
  useEffect(() => {
    let active = true;
    request("summary").then(raw => {
      if (active) { set(summary.parse(raw)); fail(""); }
    }).catch(e => {
      if (active) { set(undefined); fail(e instanceof ApiError ? e.message : "接続できません。"); }
    });
    return () => { active = false; };
  }, [version]);
  return <main>
    {error && <p role="alert">{error}</p>}
    {data && <Connections data={data} refresh={() => refresh(v => v + 1)} />}
  </main>;
}

function App() {
  const [user, setUser] = useState<User | null>();
  const [failed, error] = useState(false);
  useEffect(() => onAuthStateChanged(auth, setUser), []);
  return <>
    <header><h1>Worktree Board</h1>{user && <button onClick={() => logout()}>ログアウト</button>}</header>
    {user ? <Board key={user.uid} /> : <main><article className="stack">
      <h2>本人用ボード</h2>
      <p>共有を許可した PC の作業状況と通知を確認できます。</p>
      {user === null && <button className="primary" onClick={() => login().catch(() => error(true))}>Google でログイン</button>}
      {failed && <p>ログインを完了できませんでした。</p>}
    </article></main>}
  </>;
}
createRoot(document.querySelector("#root")!).render(<App />);
