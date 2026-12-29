import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { onAuthStateChanged, type User } from "firebase/auth";
import { Bell, CircleAlert, Monitor, Radio, RefreshCw } from "lucide-react";
import { connection } from "../cloud-contract/notices.ts";
import { auth, login, logout } from "./client.ts";
import { Connections } from "./Connections.tsx";
import { combine, format, refresh, useData } from "./data.ts";
import { Work } from "./Work.tsx";
import { History } from "./History.tsx";
import { Push, usePush } from "./Push.tsx";
import { current, disable, message, serviceWorker } from "./messaging.ts";
import { payload } from "../cloud-contract/push.ts";
import "./style.css";

const route = () => /^#\/notifications\/([a-f0-9]{64})$/.exec(location.hash)?.[1] ?? "";
function Board() {
  const { view, error, now } = useData();
  const { banner, clear } = usePush(!!view);
  const [tab, show] = useState(route() ? "通知" : "作業");
  const [notice, focus] = useState(route);
  const [selected, select] = useState("");
  const [scope, filter] = useState("すべて");
  const position = useRef(0);
  useEffect(() => {
    function navigate() { focus(route()); show("通知"); refresh(); }
    window.addEventListener("hashchange", navigate);
    return () => window.removeEventListener("hashchange", navigate);
  }, []);
  function open(id: string) {
    history.replaceState(null, "", id ? "/#/notifications/" + id : "/");
    focus(id); show("通知");
  }
  function change(name: string) {
    if (notice) open("");
    show(name);
  }
  function choose(key: string) {
    if (!selected && key) position.current = scrollY;
    select(key);
    if (!key || matchMedia("(max-width: 800px)").matches) {
      requestAnimationFrame(() => window.scrollTo(0, key ? 0 : position.current));
    }
  }
  if (!view) return <main><article>{error || "作業状況を確認中…"}{error && <button onClick={refresh}>再取得</button>}</article></main>;
  const data = view.summary;
  const rows = combine(view, now, !!error);
  const disconnected = data.devices.filter(d => Object.keys(d.slots).length && connection(d.lastSeen, now) === "offline").length;
  const stats = [
    { name: "要確認", n: rows.filter(r => r.review).length, Icon: CircleAlert },
    { name: "稼働中", n: rows.filter(r => r.running).length, Icon: Radio },
    { name: "通信途絶", n: disconnected, Icon: Monitor },
    { name: "未読", n: data.unread, Icon: Bell },
  ];
  return <main>
    <div className="line top">
      <nav>{["作業", "通知", "接続と設定"].map(s => <button key={s} aria-pressed={tab === s}
        onClick={() => change(s)}>{s}{s === "通知" && !!data.unread && " " + data.unread}</button>)}</nav>
      <button className="plain" onClick={refresh}><RefreshCw />再取得</button>
    </div>
    {error && <p role="alert">{error}　最終取得 {format(view.last)}</p>}
    {banner && <button className="primary" onClick={() => { open(banner); clear(); }}>確認が必要な作業があります</button>}
    <div hidden={tab !== "作業"}>
      <div className="stats">{stats.map(({ name, Icon, n }) => <button key={name}
        className={scope === name ? "marked" : ""} onClick={() => {
          if (name === "未読") open("");
          else { filter(scope === name ? "すべて" : name); choose(""); }
        }}><span><Icon />{name}</span><b>{error && name !== "未読" ? "—" : n}</b></button>)}</div>
      <small>全 PC の集計 · 通信途絶は PC 数、未読は通知数です。絞り込みは一覧に適用します。</small>
      <Work data={data} rows={rows} scope={scope} filter={filter} selected={selected} choose={choose} now={now} />
    </div>
    {tab === "通知" && <History id={notice} rows={rows} version={data.now} open={open}
      jump={key => { change("作業"); filter("すべて"); choose(key); }} />}
    {tab === "接続と設定" && <div className="stack"><Connections data={data} refresh={refresh} /><Push data={data} /></div>}
  </main>;
}

function App() {
  const [user, setUser] = useState<User | null>();
  const [failed, error] = useState(false);
  const [exiting, hide] = useState(false);
  async function leave() {
    hide(true);
    const own = current();
    if (own) await disable(own.id).catch(() => {});
    try { await logout(); }
    finally { hide(false); }
  }
  useEffect(() => onAuthStateChanged(auth, setUser), []);
  return <>
    <header><h1>Worktree Board</h1>{user && <button disabled={exiting} onClick={leave}>ログアウト</button>}</header>
    {user && !exiting ? <Board key={user.uid} /> : <main><article className="stack">
      <h2>本人用ボード</h2>
      <p>共有を許可した PC の作業状況と通知を確認できます。</p>
      {user === null && <button className="primary" onClick={() => login().catch(() => error(true))}>Google でログイン</button>}
      {failed && <p>ログインを完了できませんでした。</p>}
      {message() && <p role="alert">{message()}</p>}
    </article></main>}
  </>;
}
if ("serviceWorker" in navigator) {
  navigator.serviceWorker.addEventListener("message", event => {
    const value = payload.safeParse(event.data);
    if (value.success) location.hash = "/notifications/" + value.data.id;
  });
  void serviceWorker().catch(() => {});
}
createRoot(document.querySelector("#root")!).render(<App />);
