import { ProjectGraphs } from "./Graphs.tsx";
import { useNavigation } from "./navigation.ts";
import { useEffect, useReducer, useState } from "react";
import { createRoot } from "react-dom/client";
import { onAuthStateChanged, type User } from "firebase/auth";
import { Bell, GitBranch, GitGraph, LayoutGrid, LogOut, Monitor, RefreshCw, Settings2 } from "lucide-react";
import { Brand, ProjectMark, useMotion } from "../board-view/List.tsx";
import { ComputerFrame, Connect, openManager, forgetComputer, useComputer } from "./Computer.tsx";
import { auth, login, logout } from "./client.ts";
import type { LiveView } from "../cloud-contract/live.ts";
import { combine, format, presentation, refresh, useAccess, useData } from "./data.ts";
import { useFilters, Work } from "./Work.tsx";
import { History } from "./History.tsx";
import { current as subscriptionInfo, message, serviceWorker } from "./notification-client.ts";
import { connection } from "../cloud-contract/notices.ts";
import { first } from "./seen.ts";
import { payload } from "../cloud-contract/push.ts";
import "../ui/style.css";
import "./viewer.css";

function Board({ user, leave }: { user: User; leave: () => void }) {
  const role = useAccess(user.uid);
  const { view: cloud, error, now } = useData();
  const view = cloud && presentation(cloud);
  const [live, receive] = useState<LiveView>();
  useEffect(() => {
    if (!live) return;
    const timer = setTimeout(() => receive(undefined), 10000);
    return () => clearTimeout(timer);
  }, [live]);
  const [banner, setBanner] = useState("");
  useEffect(() => {
    if (!view || !subscriptionInfo()) return;
    let active = true;
    let off: (() => void) | undefined;
    void import("firebase/messaging").then(async ({ getMessaging, isSupported, onMessage }) => {
      if (!await isSupported() || !active) return;
      off = onMessage(getMessaging(), async notification => {
        const value = payload.safeParse(notification.data);
        const subscription = subscriptionInfo();
        if (!value.success || !subscription || document.hidden || !await first(value.data.id)) return;
        if (!active || subscriptionInfo()?.id !== subscription.id) return;
        setBanner(value.data.id); refresh();
      });
    }).catch(() => {});
    return () => { active = false; off?.(); };
  }, [!!view]);
  const pc = useComputer(user.uid, role === "admin" && !!view && !error, receive);
  const nav = useNavigation(!!pc.link);
  const [connecting, connect] = useState(false);
  // 同じ起動 URL を入力し直したときも、新しいフレームで接続をやり直す。
  const [attempt, retry] = useReducer((n: number) => n + 1, 0);
  const [group, choose] = useState("");
  const motion = useMotion(!!view);
  const rows = view ? combine(view, now, !!error, pc.link ? live : undefined) : [];
  const filters = useFilters(rows);
  const counts = new Map<string, number>();
  for (const { slot } of filters.filtered) counts.set(slot.groupId, (counts.get(slot.groupId) ?? 0) + 1);
  const { page: { tab, notice }, go, openNotice: open } = nav;
  if (!view) return <main className="empty">
    <p>{error || "作業状況を確認中…"}</p>
    {error && <button className="primary" onClick={refresh}>再取得</button>}
    <button className="secondary" onClick={leave}>ログアウト</button>
  </main>;
  const data = view.summary;
  const noticeScope = data.devices.flatMap(pc => [pc.deviceId, ...Object.keys(pc.slots)]).sort().join("/");
  const projects = data.groups.filter(g => data.devices.some(d => Object.values(d.slots).some(s => s.groupId === g.groupId)));
  const graph = tab === "Git 履歴";
  const current = graph ? nav.page.graph || projects[0]?.groupId : group;
  const selected = projects.find(g => g.groupId === current);
  const change = (groupId: string) => {
    if (graph) go({ graph: groupId, source: "" });
    else {
      choose(groupId);
      if (tab !== "作業") go({ tab: "作業", notice: "" });
    }
  };
  const computer = pc.link && tab === "この PC";
  function disconnect() {
    forgetComputer();
    receive(undefined);
    pc.set(undefined);
    go({ tab: "作業" }, true);
  }
  return <>
    {pc.link && <ComputerFrame live={receive} key={attempt} link={pc.link} nav={nav} leave={leave}
      disconnect={disconnect} retry={retry} enterUrl={() => connect(true)} />}
    {banner && <button className="primary banner" onClick={() => { open(banner); setBanner(""); }}>確認が必要な作業があります</button>}
    <div hidden={!!computer} className="layout viewer" data-motion={motion.animate ? "on" : "off"}>
      <nav aria-label="ボード">
        <Brand />
        <div className="switch">
          <button aria-pressed={tab === "作業"} onClick={() => go({ tab: "作業", notice: "" })}><GitBranch />ワークツリー</button>
          <button aria-pressed={graph} onClick={() => {
            // 一覧の自動選択や優先順位によって、左で選んだプロジェクトを変更しない。
            if (!graph) go({ tab: "Git 履歴", notice: "", graph: group, source: "" });
          }}><GitGraph />Git 履歴</button>
          <button aria-pressed={tab === "通知"} onClick={() => open("")}><Bell />通知{data.unread > 0 && " " + data.unread}</button>
        </div>
        <div className="projects">
          <h2>プロジェクト</h2>
          {!graph && <button aria-pressed={!current} onClick={() => change("")}><LayoutGrid />すべて<b>{filters.filtered.length}</b></button>}
          {projects.map(g => <button key={g.groupId} aria-pressed={g.groupId === current} onClick={() => change(g.groupId)}>
            <ProjectMark project={g} /><span>{g.name}</span>
            {!graph && <b>{counts.get(g.groupId) ?? 0}</b>}
          </button>)}
        </div>
        <select className="mobile" aria-label="プロジェクト" value={current ?? ""} onChange={e => change(e.target.value)}>
          {!graph && <option value="">全プロジェクト（{filters.filtered.length}）</option>}
          {projects.map(g => <option value={g.groupId} key={g.groupId}>{g.name}{!graph && "（" + (counts.get(g.groupId) ?? 0) + "）"}</option>)}
        </select>
        <div className="project-actions">
          <button onClick={() => pc.link ? go({ tab: "この PC", notice: "" }) : connect(true)}
            title="この PC のデータ共有を設定"><Monitor /><span>この PC{!pc.link && <span>を接続</span>}</span></button>
          <button onClick={leave} title="ログアウト" aria-label="ログアウト"><LogOut /><span>ログアウト</span></button>
        </div>
        <div className="connections">
          <h2>接続状況 · 同期中 {data.devices.filter(d => !error && connection(d.lastSeen, now) === "online" &&
            !(live?.deviceId === d.deviceId && live.paused)).length} 台</h2>
          {data.devices.map(d => <p key={d.deviceId}><Monitor />{d.name}
            <span>{live?.deviceId === d.deviceId && live.paused ? "共有停止中" : error ? "現在不明" : connection(d.lastSeen, now) === "online" ? "接続中" :
              d.lastSeen ? "通信途絶" : "同期待ち"}</span></p>)}
        </div>
      </nav>
      <main>
        <div className="head">
          <div><h1>{tab === "作業" ? "ワークツリー" : tab}<span className="tag">全 PC · 閲覧</span></h1>
            <p>{selected?.name ?? "全プロジェクト"}<span className="slash"> / </span>最終取得 {format(view.last)}</p>
          </div>
          <div className="actions">
            {role === "admin" && <a className="secondary" href="/manage.html" target="_blank" rel="noreferrer"
              onClick={e => { if (pc.link) { e.preventDefault(); openManager(); } }}><Settings2 />共有管理</a>}
            <button className="primary" onClick={refresh}><RefreshCw />再取得</button>
          </div>
        </div>
        {error && <p className="notice" role="alert">{error}　最終取得 {format(view.last)}</p>}
        <div hidden={tab !== "作業"}>
          <Work history={view.history} data={data} rows={rows} group={group} reset={() => choose("")}
            nav={nav} now={now} offline={!!error} motion={motion} filters={filters} />
        </div>
        <div hidden={!graph}>
          <ProjectGraphs view={view} nav={nav} now={now} offline={!!error} rows={rows} />
        </div>
        <History key={noticeScope} visible={tab === "通知"} id={notice} rows={rows} version={data.now} open={open}
          jump={key => go({ tab: "作業", selected: key, tree: false })} />
      </main>
    </div>
    {(connecting || pc.offer) && <Connect pc={pc} close={() => { pc.dismiss(); connect(false); }} connected={() => {
      pc.dismiss();
      connect(false); retry(); go({ tab: "この PC", notice: "" }, tab === "この PC");
    }} />}
  </>;
}

function App() {
  const [user, setUser] = useState<User | null>();
  const [failed, error] = useState(false);
  const [exiting, hide] = useState(false);
  async function leave() {
    forgetComputer();
    hide(true);
    try { await logout(); }
    finally { hide(false); }
  }
  useEffect(() => {
    let previous: string | undefined;
    return onAuthStateChanged(auth, account => {
      if (previous && previous !== account?.uid) forgetComputer();
      previous = account?.uid;
      setUser(account);
    });
  }, []);
  return <>
    {user && !exiting ? <Board key={user.uid} user={user} leave={leave} /> : <main className="sign-in"><article className="panel">
      <Brand />
      <h2>共有ボード</h2>
      <p>許可された Google アカウントでログインして、ワークツリーと通知を確認します。</p>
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
