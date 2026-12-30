import { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { labels, reasons } from "../../git/labels.ts";
import type { Change, Places } from "../protocol.ts";
import icon from "../../remote/public/board.svg";
import "./style.css";

function App() {
  const [board, setBoard] = useState<Places>();
  const [status, setStatus] = useState("starting");
  const [error, setError] = useState("");
  const [draft, setDraft] = useState("");
  const [busy, setBusy] = useState(false);
  const [startup, setStartup] = useState<boolean>();
  const settings = useRef<HTMLDetailsElement>(null);
  const refresh = useRef<() => void>(() => {});

  useEffect(() => {
    let active = true, reading = false, queued = false, epoch = 0;
    let last: Places | undefined;
    const report = (e: unknown) => setError(typeof e === "string" ? e : "監視プロセスと通信できません。");
    // 初回・欠番・再起動を含め、W0 は毎回一覧全体を読み直す。走査中の通知をまとめる。
    async function load() {
      if (reading) { queued = true; return; }
      reading = true;
      const at = epoch;
      try {
        const data = await invoke<Places>("list_places");
        if (active && at === epoch) {
          last = data;
          setBoard(data);
          setStatus("ready");
        }
      } catch (e) {
        if (active && at === epoch) { setBoard(undefined); setStatus("stopped"); report(e); }
      } finally {
        reading = false;
        if (active && queued) { queued = false; void load(); }
      }
    }
    refresh.current = load;
    const subscriptions = [
      listen<Change>("places-changed", ({ payload }) => {
        if (!last || payload.generation !== last.generation || payload.sequence > last.sequence) void load();
      }),
      listen<string>("monitor", ({ payload }) => {
        epoch++;
        last = undefined;
        setBoard(undefined);
        setError("");
        if (payload === "ready") void load();
        else {
          setStatus(payload);
          if (payload === "stopped") setError("保存先の使用状況と同梱ファイルを確認して再試行してください。");
        }
      }),
      listen("settings", () => {
        if (settings.current) {
          settings.current.open = true;
          settings.current.querySelector("summary")?.focus();
        }
      }),
    ];
    void Promise.all(subscriptions).then(() => { if (active) void load(); }).catch(report);
    void invoke<boolean>("startup_status").then(setStartup).catch(report);
    const visible = () => { if (!document.hidden) void load(); };
    document.addEventListener("visibilitychange", visible);
    return () => {
      active = false;
      document.removeEventListener("visibilitychange", visible);
      subscriptions.forEach(p => void p.then(off => off()).catch(() => {}));
    };
  }, []);

  async function act(action: () => Promise<void>) {
    setError("");
    setBusy(true);
    try { await action(); }
    catch (e) { setError(typeof e === "string" ? e : "操作に失敗しました。"); }
    finally { setBusy(false); refresh.current(); }
  }

  const running = status === "ready";
  const state = running ? board?.scanning ? "Git を走査中" : "監視中" :
    status === "starting" ? "起動中" : status === "restarting" ? "監視停止・再起動中" : "監視停止";
  return <>
    <header>
      <img src={icon} width="32" height="32" alt="" />
      <strong>Worktree Board</strong>
      <span className={running ? "active" : "paused"} role="status">{state}</span>
    </header>
    <main>
      <div className="bar">
        <h1>この PC</h1>
        {running ? <button disabled={busy || board?.scanning} onClick={() => void act(() => invoke("rescan"))}>再取得</button>
          : <button disabled={busy || status === "starting"} onClick={() => void act(() => invoke("retry_monitor"))}>再試行</button>}
      </div>
      <p>登録したフォルダの Git を読み取ります。閉じてもトレイで監視を続けます。</p>
      {error && <p role="alert">{error}</p>}
      {board && !board.git && <p role="alert">Git を起動できません。インストール後にアプリを再起動してください。</p>}
      {board?.failed && <p role="alert">走査に失敗しました。前回の結果を表示しています。</p>}
      {board?.partial && <p role="alert">一部を取得できませんでした。</p>}
      <form onSubmit={e => {
        e.preventDefault();
        if (!busy && running && draft.trim()) void act(async () => {
          await invoke("add_project", { path: draft.trim() });
          setDraft("");
        });
      }}>
        <label htmlFor="folder">プロジェクトの追加</label>
        <div className="entry">
          <input id="folder" value={draft} disabled={busy} autoComplete="off" spellCheck={false}
            maxLength={4096} onChange={e => setDraft(e.target.value)} placeholder="リポジトリの絶対パス" />
          <button className="primary" disabled={busy || !running || !board?.git || !draft.trim()}>登録して走査</button>
        </div>
      </form>
      {board && <>
        <div className="bar">
          <h2>ワークツリー <small>{board.rows.length} 件</small></h2>
          {board.observedAt && <small>最終走査 {new Date(board.observedAt).toLocaleTimeString("ja-JP")}</small>}
        </div>
        {!board.projects.length && <p className="empty">監視するプロジェクトを追加してください。</p>}
        {board.projects.map(p => <section key={p.id}>
          <h3>{p.name}</h3>
          {p.issues.length > 0 && <p role="alert">{p.issues.map(i => reasons[i]).join("、")}</p>}
          {board.rows.filter(r => r.projectId === p.id).map(r => <article key={r.id}>
            <div>
              <b>{r.branch ?? (r.bare ? "bare" : "detached HEAD")}</b> {r.main && <small>メイン</small>}
              <div>{r.subject ?? r.head?.slice(0, 8) ?? "先端未取得"}</div>
              <small>{r.path}</small>
            </div>
            <div>
              <div>{r.target && r.target + " · "}{labels[r.integration]}</div>
              {r.changes && <small>変更 {r.changes.tracked}　未追跡 {r.changes.untracked}　競合 {r.changes.conflicts}</small>}
              {r.presence !== "registered" && <div>場所を要確認</div>}
              {r.issues.length > 0 && <div role="alert">{r.issues.map(i => reasons[i]).join("、")}</div>}
            </div>
          </article>)}
        </section>)}
      </>}
      <details ref={settings}>
        <summary>設定と診断</summary>
        <label><input type="checkbox" checked={startup ?? false} disabled={startup === undefined || busy}
          onChange={e => {
            const enabled = e.target.checked;
            void act(async () => setStartup(await invoke<boolean>("change_startup", { enabled })));
          }} /> ログオン時にトレイで起動する</label>
        <p>共有はオフです。監視を終了するにはトレイで「終了」を選びます。</p>
        {board && <small>Node.js {board.node}　SQLite {board.sqlite}　WebView2 起動済み</small>}
      </details>
    </main>
  </>;
}

createRoot(document.getElementById("root")!).render(<App />);
