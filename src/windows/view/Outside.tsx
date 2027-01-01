import { ExternalLink, Folder, FolderGit2, Plus, Radio, Search } from "lucide-react";
import { useState } from "react";
import { SessionState } from "../../board-view/Reading.tsx";
import { isWaiting } from "../../board/model.ts";
import { clock, live, monthDay, notifications, products, sessionStates, stamp, states } from "../../ui/view.ts";
import type { OutsideSession } from "../outside.ts";
import type { Places } from "../protocol.ts";
type OpenChat = (input: { generation: string; outside: string }) => Promise<void>;

export function ongoing(s: OutsideSession) {
  return live(s) || isWaiting(s.state);
}

function SessionLine({ item, generation, openChat }: { item: OutsideSession; generation: string; openChat: OpenChat }) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  async function open() {
    setBusy(true);
    setError("");
    try { await openChat({ generation, outside: item.id }); }
    catch (e) { setError((e as Error).message); }
    finally { setBusy(false); }
  }
  return <div className="outside-session">
    <div><strong>{products[item.source]}{item.parent && "（子）"}</strong><code>{item.key}</code></div>
    <div>{sessionStates(item).map(state => <SessionState key={state} state={state} />)}</div>
    <div><time dateTime={item.at} title={stamp(item.at)}>{monthDay(item.at)} {clock(item.at)}</time>
      <small>{notifications[item.kind]}</small></div>
    {!item.parent && <button onClick={open} disabled={busy}>{busy ? "照合中…" : "チャットを開く"}<ExternalLink /></button>}
    {error && <small role="alert" className="warning">{error}</small>}
  </div>;
}

export function Outside({ board, register, connect, openChat }: {
  board: Places; register: (root: string) => void; connect: () => void; openChat: OpenChat;
}) {
  const [query, search] = useState("");
  const [onlyLive, filter] = useState(false);
  const groups = new Map<string, OutsideSession[]>();
  const items = board.outside.filter(s => (!onlyLive || ongoing(s)) &&
    [s.cwd, s.root, s.key, products[s.source], ...sessionStates(s).map(state => states[state])]
      .join(" ").toLowerCase().includes(query.trim().toLowerCase()));
  for (const item of items.toSorted((a, b) => Number(ongoing(b)) - Number(ongoing(a)))) {
    const group = groups.get(item.cwd) ?? [];
    group.push(item);
    groups.set(item.cwd, group);
  }
  return <main className="outside-view">
    <div className="head">
      <div><div className="board-title"><h1>登録外</h1><span className="monitor">この PC のみ</span></div>
        <p>未登録のフォルダで動く Codex と Claude Code の最終通知を表示します。</p>
      </div>
      <button className="secondary" onClick={connect}><Radio />連携設定</button>
    </div>
    {board.outsideFailed && <p role="alert" className="notice warning">登録外の通知を更新できません。保存先とアクセス権を確認してください。</p>}
    <div className="outside-tools">
      <label className="search"><Search /><input type="search" placeholder="フォルダ・製品名・状態で検索"
        aria-label="登録外を検索" value={query} onChange={e => search(e.target.value)} /></label>
      <label><input type="checkbox" checked={onlyLive} onChange={e => filter(e.target.checked)} />処理中・待ちのみ</label>
      <small role="status">{groups.size} フォルダ・{items.length} セッション</small>
    </div>
    {!groups.size && <div className="panel outside-empty">
      {!board.outside.length ? <><h2>登録外の通知はまだありません</h2>
        <p>「連携設定」でフックを接続し、登録していないフォルダで新しい会話を始めてください。</p></> :
        <><p>条件に一致するセッションはありません。</p>
          <button className="secondary" onClick={() => { search(""); filter(false); }}>絞り込みを解除</button></>}
    </div>}
    {[...groups].map(([cwd, entries]) => {
      const root = entries[0]!.root;
      const Icon = root ? FolderGit2 : Folder;
      return <section key={cwd} className="panel outside-folder">
        <header><Icon /><div><h2>{cwd.split(/[/\\]/).at(-1) || cwd}</h2><code>{cwd}</code>
          {root && root !== cwd && <small>Git ルート　{root}</small>}</div>
          {root ? <button className="secondary" onClick={() => register(root)}><Plus />プロジェクトに登録</button> :
            <small>Git 未検出</small>}
        </header>
        {entries.map(item => <SessionLine key={item.id} item={item} generation={board.generation} openChat={openChat} />)}
      </section>;
    })}
    <p className="muted">最終通知から24時間以内の最大100件を表示します。監視を終了すると一覧は消えます。</p>
  </main>;
}
