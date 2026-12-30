import { ProjectGraphs } from "./Graphs.tsx";
import { useNavigation } from "./navigation.ts";
import { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { onAuthStateChanged, type User } from "firebase/auth";
import { Bell, CircleAlert, Monitor, Radio, RefreshCw } from "lucide-react";
import { connection } from "../cloud-contract/notices.ts";
import { auth, login, logout } from "./client.ts";
import { combine, format, refresh, useData } from "./data.ts";
import { Work } from "./Work.tsx";
import { History } from "./History.tsx";
import { current, message, serviceWorker } from "./notification-client.ts";
import { first } from "./seen.ts";
import { payload } from "../cloud-contract/push.ts";
import "./style.css";

function Board() {
  const { view, error, now } = useData();
  const [banner, setBanner] = useState("");
  useEffect(() => {
    if (!view || !current()) return;
    let active = true;
    let off: (() => void) | undefined;
    void import("firebase/messaging").then(async ({ getMessaging, isSupported, onMessage }) => {
      if (!await isSupported() || !active) return;
      off = onMessage(getMessaging(), async notification => {
        const value = payload.safeParse(notification.data);
        const subscription = current();
        if (!value.success || !subscription || document.hidden || !await first(value.data.id)) return;
        if (!active || current()?.id !== subscription.id) return;
        setBanner(value.data.id); refresh();
      });
    }).catch(() => {});
    return () => { active = false; off?.(); };
  }, [!!view]);
  const nav = useNavigation();
  const { page: { tab, notice }, go, openNotice: open } = nav;
  const [scope, filter] = useState("すべて");
  const change = (tab: string) => go({ tab, notice: "", ...(tab === "Git 履歴" && !nav.page.graph &&
    { graph: rows.find(r => r.key === nav.page.selected)?.slot.groupId ?? "" }) });
  if (!view) return <main><article>{error || "作業状況を確認中…"}{error && <button onClick={refresh}>再取得</button>}</article></main>;
  const data = view.summary;
  const rows = combine(view, now, !!error);
  // 表示先の解除時には、戻る操作用に保持した通知も破棄する。
  const noticeScope = data.devices.flatMap(pc => [pc.deviceId, ...Object.keys(pc.slots)]).sort().join("/");
  const disconnected = data.devices.filter(d => Object.keys(d.slots).length && connection(d.lastSeen, now) === "offline").length;
  const stats = [
    { name: "要確認", n: rows.filter(r => r.review).length, Icon: CircleAlert },
    { name: "稼働中", n: rows.filter(r => r.running).length, Icon: Radio },
    { name: "通信途絶", n: disconnected, Icon: Monitor },
    { name: "未読", n: data.unread, Icon: Bell },
  ];
  return <main>
    <div className="line top">
      <nav>{["作業", "Git 履歴", "通知"].map(s => <button key={s} aria-pressed={tab === s}
        onClick={() => change(s)}>{s}{s === "通知" && !!data.unread && " " + data.unread}</button>)}</nav>
      <button className="plain" onClick={refresh}><RefreshCw />再取得</button>
    </div>
    {error && <p role="alert">{error}　最終取得 {format(view.last)}</p>}
    <small className="fetched">画面の最終取得 {format(view.last)}</small>
    {banner && <button className="primary" onClick={() => { open(banner); setBanner(""); }}>確認が必要な作業があります</button>}
    <div hidden={tab !== "作業"}>
      <div className="stats">{stats.map(({ name, Icon, n }) => <button key={name}
        className={scope === name ? "marked" : ""} onClick={() => {
          if (name === "未読") open("");
          else { filter(scope === name ? "すべて" : name); }
        }}><span><Icon />{name}</span><b>{error && name !== "未読" ? "—" : n}</b></button>)}</div>
      <small>全 PC の集計 · 通信途絶は PC 数、未読は通知数です。絞り込みは一覧に適用します。</small>
      <Work history={view.history} data={data} rows={rows} scope={scope} filter={filter} nav={nav} now={now} />
    </div>
    <div hidden={tab !== "Git 履歴"}>
      <ProjectGraphs view={view} nav={nav} now={now} offline={!!error} rows={rows} />
    </div>
    <History key={noticeScope} visible={tab === "通知"} id={notice} rows={rows} version={data.now} open={open}
      jump={key => go({ tab: "作業", selected: key, tree: false })} />
  </main>;
}

function App() {
  const [user, setUser] = useState<User | null>();
  const [failed, error] = useState(false);
  const [exiting, hide] = useState(false);
  async function leave() {
    hide(true);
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
