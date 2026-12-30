import { useEffect, useMemo, useRef, useState } from "react";
import { ArrowDown, RefreshCw } from "lucide-react";
import { CommitDetail, CommitList } from "../board-view/Commits.tsx";
import { answer, permitted, type GraphCommit, type Query } from "../cloud-contract/graph.ts";
import type { Permission } from "../cloud-contract/view.ts";
import type { Navigation } from "./navigation.ts";
import { ApiError, request } from "./client.ts";
import { format, type Entry, type View } from "./data.ts";
import { retained } from "./status.ts";
import { connection } from "../cloud-contract/notices.ts";

const messages = {
  changed: "履歴が更新されました。先頭から再取得してください。", missing: "未取得", waiting: "初回取得待ち",
  offline: "この PC が接続すると取得できます", expired: "取得期限切れ。再取得してください。",
  failed: "履歴の取得に失敗しました", unavailable: "作業場所を確認できません", oversized: "1件の情報が上限を超えています",
};
interface Loaded { version: string; at: string; next: string | null; commits: GraphCommit[]; shallow: boolean; omitted: number }
interface Source {
  slotId: string; name: string; grant: Permission | undefined; target: string | undefined;
  status: string; version: number; placeId?: string; stopped: boolean;
}
type Summary = { at: string; ids: string[]; title: string };
type Summaries = Record<string, Summary>;

function useGraph(source: Source, active: boolean, offline: boolean) {
  const { slotId, placeId, grant } = source;
  const [page, set] = useState<Loaded>();
  const [error, warn] = useState("");
  const [busy, wait] = useState(false);
  const [online, wake] = useState(!document.hidden);
  const [action, load] = useState<{ cursor?: string; refresh?: boolean }>({});
  const latest = useRef(page);
  const completed = useRef<typeof action>(undefined);
  const [observed, recheck] = useState(source.version);
  useEffect(() => {
    // 一覧の通番は稼働の更新でも進む。依頼中の版は受付番号の照会時に検査される。
    if (!busy && latest.current) recheck(source.version);
  }, [source.version]);
  const kind = placeId ? "worktreeGraph" : "projectGraph";
  const allowed = !!grant?.options.includes(kind);
  useEffect(() => {
    if (!allowed) { latest.current = undefined; set(undefined); }
  }, [allowed]);
  useEffect(() => {
    const toggle = () => wake(!document.hidden);
    document.addEventListener("visibilitychange", toggle);
    return () => document.removeEventListener("visibilitychange", toggle);
  }, []);
  useEffect(() => {
    if (!allowed || !active || !online || offline) { wait(false); return; }
    let alive = true;
    let timer: ReturnType<typeof setTimeout>;
    const controller = new AbortController();
    const resume = completed.current === action;
    const q: Query = { slotId, kind, ...(placeId && { placeId }), ...(!resume && action) };
    const pause = (ms: number) => new Promise<void>(resolve => { timer = setTimeout(resolve, ms); });
    async function run() {
      const start = performance.now();
      const previous = latest.current;
      const url = new URLSearchParams({ slotId, kind, ...(placeId && { placeId }), ...(q.cursor && { cursor: q.cursor }) });
      let delay = 750;
      let ticket = "";
      let fresh = !!q.refresh;
      let remaining = 90000;
      while (alive && performance.now() - start < remaining) {
        try {
          const read = async (path: string, body?: object) => answer.parse(await request(path, body, controller.signal));
          let result = ticket ? await read("v2/queries/" + ticket) : fresh ? await read("v2/queries", q) : await read("v2/pages?" + url);
          if (!alive) return;
          if (result.status === "missing") result = await read("v2/queries", q);
          if (!alive) return;
          fresh = false;
          if (result.status === "ready") {
            if (!permitted(grant!, q, result.page)) throw new ApiError(403);
            if (q.cursor && (!previous || previous.version !== result.version)) { warn(messages.changed); return; }
            if (resume && previous) {
              warn(previous.version === result.version ? "" : messages.changed);
              return;
            }
            const before = q.cursor ? previous : undefined;
            const commits = [...(before?.commits ?? []), ...result.page.commits];
            if (new Set(commits.map(c => c.id)).size !== commits.length) { warn(messages.changed); return; }
            const value = { ...result.page, version: result.version, at: result.at, next: result.next, commits,
              omitted: (before?.omitted ?? 0) + result.page.omitted };
            completed.current = action;
            latest.current = value;
            set(value); warn("");
            return;
          }
          if (result.status === "pending") {
            ticket = result.id;
            remaining = Math.min(remaining, Math.max(1000, Date.parse(result.expires) - Date.now() + performance.now() - start + 500));
          } else if (result.status === "waiting") warn(messages.waiting);
          else { warn(messages[result.status]); return; }
          await pause(delay);
          delay = Math.min(5000, Math.round(delay * 1.6));
        } catch (e) {
          if (!alive) return;
          if (e instanceof ApiError && e.code === 429) { warn("混雑中・再試行待ち"); await pause(e.retry); continue; }
          if (e instanceof ApiError && [401, 403].includes(e.code)) {
            latest.current = undefined; set(undefined); warn("共有解除または権限の失効");
          } else warn("履歴を取得できませんでした。再取得してください。");
          return;
        }
      }
      if (alive) warn("取得がタイムアウトしました。");
    }
    wait(true); warn("");
    void run().finally(() => { if (alive) wait(false); });
    return () => { alive = false; clearTimeout(timer); controller.abort(); };
  }, [slotId, placeId, active, online, offline, source.stopped, allowed, action, observed]);
  return { page, busy, error, load, allowed };
}

export function Graph({ source, nav, active, offline, summary, update, matches }: {
  source: Source; nav: Navigation; active: boolean; offline: boolean; summary?: Summaries;
  update?: (key: string, value: Summary | undefined) => void; matches?: string[];
}) {
  const { page, busy, load, error, allowed } = useGraph(source, active, offline);
  const { slotId, placeId } = source;
  const prefix = slotId + "-" + (placeId ?? "all") + "-";
  const { picks } = nav.page;
  const selected = picks[prefix];
  const commits = useMemo(() => page?.commits.map(c => ({ ...c, author: c.author ?? null, subject: c.subject ?? null, refs: c.refs ?? [] })) ?? [], [page]);
  const current = commits.find(c => c.id === selected);
  const savedHead = source.stopped && error === messages.changed;
  const jump = (id: string) => nav.go({ picks: { ...picks, [prefix]: id } });
  // 画面内のボタンはこの列だけを閉じる。ブラウザの戻るは両列の操作順をたどる。
  const close = () => {
    nav.go({ picks: { ...picks, [prefix]: "" } }, true);
    requestAnimationFrame(() => document.getElementById(prefix + "commit-" + selected)?.focus());
  };
  useEffect(() => {
    const first = page?.commits[0];
    update?.(slotId, page ? { at: page.at, title: first ? first.subject ?? first.oid?.slice(0, 12) ?? "件名は非共有" : "先端なし",
      ids: page.commits.flatMap(c => c.oid ? [c.oid] : []) } : undefined);
  }, [page, slotId]);
  if (!source.version) return <p>初回の同期待ち</p>;
  if (!allowed) return <p>{source.grant ? "履歴は共有対象外" : "旧版で取得不可"}</p>;
  return <div className="remote-graph" onKeyDown={e => {
    if (e.key === "Escape" && current) { e.preventDefault(); close(); }
  }}>
    <div className="line">
      <small>{page ? (source.stopped ? "前回 · " : "") + format(page.at) + " 取得 · " + commits.length + "件" : "未取得"}</small>
      <button className="plain" disabled={busy || offline || source.stopped && !savedHead}
        onClick={() => load(savedHead ? {} : { refresh: true })}><RefreshCw />{savedHead ? "保存済みの先頭を表示" : "履歴を更新"}</button>
    </div>
    {busy && <p role="status">履歴を取得中…</p>}
    {offline ? <p>オフライン・表示中の履歴は前回値です。</p> : error && <p role="alert">{error}</p>}
    {page?.shallow && <p>浅いクローンのため親が未取得の箇所があります。</p>}
    {!!page?.omitted && <small>共有から除外 {page.omitted} 項目</small>}
    {page && (!commits.length ? <p>コミットはまだありません。</p> : <>
      <div className="graph-scroll" hidden={!!current} id={prefix + "scroll"}>
        <CommitList commits={commits} selected={selected} prefix={prefix} select={jump} target={source.target ?? null} size={44} />
      </div>
      {current && <section className="commit-detail" key={current.id}>
        {summary && <small>{current.oid && !source.stopped && matches?.includes(current.oid) ?
          "別の PC にも同じコミットがあります" : "もう一方では未確認"}</small>}
        <CommitDetail inline shared prefix={prefix} commit={current} commits={commits} close={close} jump={jump} />
      </section>}
      {page.next && <button className="more-commits" disabled={busy || offline} onClick={() => load({ cursor: page.next! })}>
        <ArrowDown />さらに古いコミットを表示</button>}
    </>)}
  </div>;
}

export function WorktreeGraph({ entry, nav, enabled }: { entry: Entry; nav: Navigation; enabled: boolean }) {
  if (!enabled) return <p>履歴の取得は停止中です。</p>;
  if (entry.r.presence !== "registered") return <p>作業場所を確認できません。</p>;
  if (entry.value.git === "bare") return <p>bare 管理元です。プロジェクトの Git 履歴を確認してください。</p>;
  if (entry.r.git.reason === "unborn") return <p>初回コミット前です。</p>;
  return <Graph source={{ slotId: entry.slotId, placeId: entry.r.placeId, grant: entry.grant, name: entry.pc.name,
    status: entry.status, version: entry.slot.version, stopped: entry.status === "通信途絶", target: entry.value.branch }}
    nav={nav} active={nav.page.tab === "作業" && nav.page.tree} offline={entry.status === "現在不明"} />;
}

export function ProjectGraphs({ view, nav, now, offline, rows }: {
  view: View; nav: Navigation; now: number; offline: boolean; rows: Entry[];
}) {
  const [summaries, set] = useState<Summaries>({});
  const groups = view.summary.groups.filter(g => view.summary.devices.some(d => Object.values(d.slots).some(s => s.groupId === g.groupId)));
  const group = nav.page.graph || groups[0]?.groupId;
  const sources = view.summary.devices.flatMap(pc => Object.entries(pc.slots).flatMap(([slotId, slot]) => {
    if (slot.groupId !== group || slot.version && !retained(slot, now)) return [];
    const state = connection(pc.lastSeen, now);
    const stopped = state !== "online";
    const target = rows.find(r => r.slotId === slotId && r.r.main)?.r.text?.target;
    return [{ name: pc.name, slotId, version: slot.version, grant: slot.version ? view.grants[slotId] : undefined, target, stopped,
      status: offline ? "現在不明" : state === "offline" ? "通信途絶" : !stopped && slot.version ? "接続中" : "同期待ち" }];
  }));
  const selected = sources.some(s => s.slotId === nav.page.source) ? nav.page.source : sources[0]?.slotId;
  useEffect(() => {
    const valid = new Set(sources.filter(s => view.history && s.grant?.options.includes("projectGraph")).map(s => s.slotId));
    set(old => Object.fromEntries(Object.entries(old).filter(([key]) => valid.has(key))));
  }, [view.summary.now, group]);
  return <>
    <div className="line">
      <h2>Git 履歴</h2>
      <select aria-label="履歴のプロジェクト" value={group ?? ""} onChange={e => nav.go({ graph: e.target.value, source: "" })}>
        {!sources.length && <option value={group ?? ""}>共有データなし</option>}
        {groups.map(g => <option key={g.groupId} value={g.groupId}>{g.name}</option>)}
      </select>
      <button onClick={() => nav.go({ tab: "作業" })}>作業に戻る</button>
    </div>
    {!sources.length && <p>共有中のプロジェクトがありません。</p>}
    {!view.history && <p>履歴の取得は停止中または旧版で取得不可です。</p>}
    <div className="pc-tabs">{sources.map(s => <button key={s.slotId} aria-pressed={selected === s.slotId}
      onClick={() => nav.go({ source: s.slotId })}>{s.name} · {s.status}
      <small>{summaries[s.slotId]?.title ?? "先端未取得"}</small>
      {summaries[s.slotId] && <small>{format(summaries[s.slotId]!.at)} 取得</small>}
    </button>)}</div>
    <div className="comparisons">{view.history && sources.map(s => <article className={s.slotId === selected ? "visible" : ""} key={s.slotId}>
      <h3>{s.name} · {s.status}</h3>
      <small>比較先 {s.target ?? "未設定・共有対象外"}</small>
      <Graph source={s} active={nav.page.tab === "Git 履歴"} offline={offline} nav={nav} summary={summaries}
        matches={offline ? [] : sources.filter(o => o.slotId !== s.slotId && !o.stopped && o.grant?.options.includes("oid"))
          .flatMap(o => summaries[o.slotId]?.ids ?? [])}
        update={(key, value) => set(old => {
          const next = { ...old };
          if (value) next[key] = value;
          else delete next[key];
          return next;
        })} />
    </article>)}</div>
  </>;
}
