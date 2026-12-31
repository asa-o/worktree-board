import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { Activity, ArrowLeft, Bell, CheckCircle2, GitBranch, GitGraph, LayoutGrid, Monitor, RefreshCw, Search, TriangleAlert, X } from "lucide-react";
import { Brand, Labels, ListInfo, ListRow, Metric, ProjectMark, useMotion } from "../../board-view/List.tsx";
import { Changes, GitResult, Priority, SessionState, gitLabels } from "../../board-view/Reading.tsx";
import { compare, fromShared, pick } from "../../board-view/model.ts";
import { orders, products, results, scopes, stages, states } from "../../board-view/labels.ts";
import { live } from "../../board-view/local.ts";
import { clock, stamp } from "../../board-view/time.ts";
import { fieldLabels } from "../../cloud-contract/labels.ts";
import type { Extra } from "../../cloud-contract/progress.ts";
import { reasons } from "../../git/labels.ts";
import type { History, SharedBoard, SharedSlot } from "../reader.ts";
import type { Portion, ReaderAction } from "../viewer.ts";
import { freshness } from "../freshness.ts";
import { command } from "./monitor.ts";
import { Comparison, SharedGraph } from "./SharedGraph.tsx";
import { SharedNotices } from "./SharedNotices.tsx";

function useReader(generation: string, active: boolean, change: number) {
  const [board, setBoard] = useState<SharedBoard>();
  const [error, warn] = useState(false);
  const [now, time] = useState(0);
  const [front, show] = useState(!document.hidden);
  const [attempt, retry] = useState(0);
  const visible = active && front;
  const serial = useRef(0);
  useEffect(() => {
    const visibility = () => show(!document.hidden);
    document.addEventListener("visibilitychange", visibility);
    return () => document.removeEventListener("visibilitychange", visibility);
  }, []);
  function action(value: ReaderAction) {
    if (value === "logout") { serial.current++; setBoard(undefined); }
    void command("change_reader", { generation, action: value }).then(() => retry(n => n + 1)).catch(() => warn(true));
  }
  useEffect(() => {
    if (!visible) { setBoard(undefined); return; }
    action("open");
    return () => { void command("change_reader", { generation, action: "close" }).catch(() => {}); };
  }, [visible, generation]);
  useEffect(() => {
    if (!visible) return;
    const id = ++serial.current;
    let tick: ReturnType<typeof setInterval> | undefined;
    async function load() {
      const data = await command<Portion>("read_shared", { generation, offset: 0 });
      const at = performance.now();
      let part = data;
      while (id === serial.current && part.more) {
        part = await command<Portion>("read_shared", { generation, offset: data.slots.length, expected: data.revision });
        data.slots.push(...part.slots);
      }
      if (id !== serial.current) return;
      setBoard(data);
      warn(false);
      const update = () => time(data.now + performance.now() - at);
      update();
      tick = setInterval(update, 1000);
    }
    void load().catch(() => { if (id === serial.current) { setBoard(undefined); warn(true); } });
    return () => { serial.current++; clearInterval(tick); };
  }, [visible, generation, change, attempt]);
  return { board: visible ? board : undefined, now, error, action };
}

const initial = { pc: "", group: "", query: "", category: "すべて", scope: scopes[0] as string, order: orders[0] as string };
const normalize = (s: string) => s.normalize("NFKC").toLowerCase();
const presence = { registered: "登録中", unavailable: "取得不可", missing: "所在要確認" };
function entries(slots: SharedSlot[], now: number) {
  return slots.flatMap(slot => {
    const source = freshness(slot, now);
    const fresh = source === "同期済み" || source === "この PC";
    if (!slot.view || Date.parse(slot.view.expiresAt) <= now) return [];
    return slot.view.rows.map(row => {
      const value = fromShared(slot.pc, slot.slot, row);
      const key = [slot.generation, slot.epoch, value.key].join("/");
      return { key, value, slot, row, source, fresh, version: slot.view!.version };
    });
  });
}
type Entry = ReturnType<typeof entries>[number];
const categories = [
  { name: "すべて", Icon: LayoutGrid, match: () => true },
  { name: "要確認", Icon: TriangleAlert, match: (e: Entry) => e.fresh && e.value.priority < 5 },
  { name: "稼働中", Icon: Activity, match: (e: Entry) => e.fresh && e.value.activity.some(live) },
  { name: "履歴内", Icon: CheckCircle2, match: (e: Entry) => ["included", "same", "mapped"].includes(e.value.git) },
  { name: "前回値", Icon: Monitor, match: (e: Entry) => !e.fresh },
];

export function Shared({ generation, active, change, wide, back }: {
  generation: string; active: boolean; change: number; wide: boolean; back: () => void;
}) {
  const { board, now, error, action } = useReader(generation, active, change);
  const [f, filter] = useState(initial);
  const [selected, choose] = useState<string | null>();
  const [mode, setMode] = useState<"list" | "graph" | "notices">("list");
  const comparePCs = mode === "graph", notices = mode === "notices";
  const [tree, showTree] = useState(false);
  const motion = useMotion(active);
  const last = useRef(f);
  const returning = useRef("");
  const slots = board?.slots ?? [];
  const devices = new Map(slots.map(s => [s.pc, s.name]));
  const groups = new Map(slots.map(s => [s.group, s.project]));
  const rows = entries(slots, now);
  const words = normalize(f.query).trim().split(/\s+/);
  const pool = rows.filter(({ slot: s, value: v, row: r }) => {
    const text = normalize([s.name, s.project, ...Object.values(r.text ?? {}), stages[v.stage], results[v.verification],
      gitLabels[v.git], v.reason, ...v.activity.flatMap(a => [products[a.source], states[a.state]])].join(" "));
    return (!f.pc || s.pc === f.pc) && (!f.group || s.group === f.group) &&
      (f.scope === "すべて" || v.git !== "bare" && v.main === (f.scope === "メインのみ")) && words.every(w => text.includes(w));
  });
  const match = pool.filter(categories.find(c => c.name === f.category)!.match).sort((a, b) =>
    (f.order === orders[0] ? Number(b.fresh) - Number(a.fresh) : 0) || compare(a.value, b.value, f.order));
  const entry = rows.find(r => r.key === selected);
  const first = match[0]?.key;
  const included = match.some(r => r.key === selected);
  const narrow = !wide && !!selected && mode === "list";
  useLayoutEffect(() => {
    if (!active || !board) return;
    if (!["受信中", "切断"].includes(board.state)) {
      if (["ログイン前", "権限失効", "更新が必要", "認証失敗"].includes(board.state)) {
        choose(undefined); filter(initial); showTree(false); setMode("list");
      }
      return;
    }
    if (mode !== "list") return;
    const manual = last.current !== f;
    last.current = f;
    choose(pick(selected, included, first, manual, wide));
  }, [active, board, mode, first, f, included, selected, wide]);
  useLayoutEffect(() => {
    if (!active) return;
    if (narrow) document.querySelector<HTMLButtonElement>(".shared .return-list")?.focus({ preventScroll: true });
    else if (returning.current) {
      (document.getElementById(returning.current) ?? document.getElementById("shared-search"))?.focus({ preventScroll: true });
      returning.current = "";
    }
  }, [active, narrow, selected]);
  if (!active) return null;
  const close = () => { returning.current = selected ?? ""; choose(null); showTree(false); };
  const state = board?.state;
  const reading = state === "受信中" || state === "切断";
  const pcName = (pc: string) => {
    const name = devices.get(pc);
    return [...devices.values()].filter(n => n === name).length > 1 ? name + " · " + pc.slice(0, 8) : name!;
  };
  const latest = slots.flatMap(s => s.view ? [s.view.receivedAt] : []).sort().at(-1);
  const toLocal = <button onClick={back}><ArrowLeft />この PC</button>;
  const navigate = (value: typeof mode) => { setMode(value); showTree(false); };
  function openNotice(slot: string, place: string) {
    const row = rows.find(e => e.slot.slot === slot && e.row.placeId === place);
    if (!row) return;
    filter(initial);
    choose(row.key);
    navigate("list");
    if (wide) requestAnimationFrame(() => document.getElementById(row.key)?.focus());
  }
  return <div className="desktop layout shared" data-motion={motion.animate ? "on" : "off"} onKeyDown={e => {
    if (e.key === "Escape" && !e.defaultPrevented && !e.nativeEvent.isComposing && selected &&
        mode === "list" && e.target !== document.getElementById("shared-search")) close();
  }}>
    <div className="rail" inert={narrow && !!reading}><nav aria-label="全 PC のメニュー">
      <Brand />
      <div>
        <button aria-pressed={mode === "list"} onClick={() => navigate("list")}><GitBranch />ワークツリー</button>
        <button aria-pressed={comparePCs} disabled={!reading} onClick={() => navigate("graph")}><GitGraph />Git 履歴</button>
        <button aria-pressed={notices} disabled={!reading} onClick={() => navigate("notices")}><Bell />通知</button>
      </div>
      {reading && !notices && <div><h2>共通プロジェクト</h2>
        <button aria-pressed={!f.group} onClick={() => filter({ ...f, group: "" })}><LayoutGrid />すべて<b>{rows.length}</b></button>
        {[...groups].map(([id, name]) => <button key={id} aria-pressed={f.group === id} onClick={() => filter({ ...f, group: id })}>
          <ProjectMark project={{ name }} />{name}<b>{rows.filter(e => e.slot.group === id).length}</b>
        </button>)}
      </div>}
      {reading && <div className="machines"><h2>接続状況</h2>{[...devices.keys()].map(pc =>
        <button key={pc} aria-pressed={pc === f.pc && mode === "list"} onClick={() => {
          navigate("list"); filter({ ...f, pc: f.pc === pc ? "" : pc });
        }}><Monitor /><span>{pcName(pc)}<small>{[...new Set(slots.filter(s => s.pc === pc).map(s => freshness(s, now)))].join("・")}</small></span></button>)}</div>}
      <div className="device">{toLocal}</div>
    </nav></div>
    <div className="compact-bar" inert={narrow && !!reading}>{toLocal}
      {reading && <>
        {mode !== "list" && <button onClick={() => navigate("list")}><GitBranch />一覧</button>}
        {!comparePCs && <button onClick={() => navigate("graph")}><GitGraph />Git 履歴</button>}
        {!notices && <button onClick={() => navigate("notices")}><Bell />通知</button>}
      </>}
    </div>
    <main>
      <div className="head" inert={narrow && !!reading}>
        <div><h1>全 PC <span className="reader-label">閲覧専用</span></h1>
          <p>{reading ? comparePCs ? "Git 履歴の比較" : notices ? "通知" : "共有されたワークツリー" : "この PC の監視と共有の閲覧は別々に使えます。"}</p>
        </div>
        {reading && <div className="actions">
          {latest && <small title={stamp(latest)}>最終受信 {clock(latest)}</small>}
          <button className="secondary" onClick={() => { filter(initial); choose(undefined); navigate("list"); action("logout"); }}>ログアウト</button>
          <button className="primary" onClick={() => action("refresh")}><RefreshCw />再取得</button>
        </div>}
      </div>
      {!reading ? <div className="panel empty">
        <h2 role="status">{error ? "閲覧情報を取得できません" : state === "未設定" ? "全 PC の接続先が未設定です" :
          state === "権限失効" ? "閲覧許可を確認してください" : state === "更新が必要" ? "対応する版に更新してください" :
          state === "ログイン前" ? "共有した作業を確認する" : state === "認証失敗" ? "ログインできませんでした" : state ?? "接続を確認中…"}</h2>
        <p>{state === "未設定" ? "「この PC」に戻り、「共有設定」で登録済み PC の接続設定を取り込んでください。" :
          state === "権限失効" ? "追加 PC の場合は「この PC」の「共有設定」で申請状況を確認してください。所有者の承認と端末登録が必要です。" :
          "所有者または追加 PC 用に指定した Google アカウントを使います。ログインは共有設定と共通で、この Windows ユーザーに保存されます。"}</p>
        <div className="actions">
          {state === "ログイン前" || state === "認証失敗" ? <button className="primary" onClick={() => action("login")}>Google でログイン</button> :
            state === "未設定" || error ? <button className="secondary" onClick={() => action("refresh")}>再取得</button> :
            <button className="secondary" onClick={() => action("logout")}>{state === "ログイン中" ? "中止" : "ログアウト"}</button>}
        </div>
      </div> : <>
        {state === "切断" && <p role="status" className="notice warning">閲覧側の通信が切れました。前回値を表示しています。</p>}
        {slots.filter(s => !s.view || Date.parse(s.view.expiresAt) <= now).map(s =>
          <p className="notice warning" role="status" key={s.slot}>{pcName(s.pc)}　{ s.project }　{freshness(s, now)}</p>)}
        {notices ? <SharedNotices generation={generation} slots={slots} pcName={pcName} now={now} open={openNotice} /> :
          comparePCs ? <Comparison generation={generation} slots={slots} group={f.group} pcName={pcName} now={now}
          select={group => filter({ ...f, group })} /> : <>
          <div className="metrics" role="group" aria-label="分類" inert={narrow}>
            {categories.map(({ name, Icon, match }, i) => <Metric key={name} index={i} label={name} Icon={Icon}
              count={pool.filter(match).length} selected={f.category === name} choose={() => filter({ ...f, category: name })} />)}
          </div>
          <div className={"content" + (selected ? " selected" : "")}>
            <section className="panel list" inert={narrow}>
              <div className="controls">
                <div className="search"><Search /><input id="shared-search" type="search" aria-label="検索" placeholder="共有された項目を検索"
                  value={f.query} onChange={e => filter({ ...f, query: e.target.value })} /></div>
                <select aria-label="PC" value={f.pc} onChange={e => filter({ ...f, pc: e.target.value })}>
                  <option value="">すべての PC</option>{[...devices.keys()].map(pc => <option value={pc} key={pc}>{pcName(pc)}</option>)}
                </select>
                <select aria-label="共通プロジェクト" value={f.group} onChange={e => filter({ ...f, group: e.target.value })}>
                  <option value="">全プロジェクト</option>{[...groups].map(([id, name]) => <option value={id} key={id}>{name}</option>)}
                </select>
                <select aria-label="並び順" value={f.order} onChange={e => filter({ ...f, order: e.target.value })}>
                  {orders.map(o => <option key={o}>{o}</option>)}
                </select>
              </div>
              <ListInfo {...motion} count={match.length} total={rows.length} selected={f.scope} choose={scope => filter({ ...f, scope })} />
              <Labels />
              {match.map(({ value: v, key, slot, row, source, fresh }) => <ListRow key={key} id={key} value={v} shared
                selected={selected === key} project={slot.project} caption={<span className={fresh ? "shared-from" : "warning"}>
                  {pcName(slot.pc)} · {source}{!fresh && source !== "前回値" && "（前回値）"}</span>}
                choose={() => { choose(key); showTree(false); }}>
                <span className="activity">
                  {v.activity.map((a, i) => <span className="activity-item" key={i}><span>{products[a.source]}</span>
                    <SessionState state={a.state} archived={!fresh} />{a.count > 1 && "×" + a.count}</span>)}
                  <span className={"stage " + v.stage}>{stages[v.stage]}</span><small>検証 {results[v.verification]}</small>
                </span>
                <span className="comparison"><GitResult status={v.git} /><small>{row.text?.target && "→ " + row.text.target}</small>
                  <small>{presence[row.presence]}</small></span>
                <span className="change">{v.changes ? <>
                  <span className={v.changes.tracked + v.changes.untracked ? "warning" : ""}>
                    {v.changes.conflicts ? "競合 " + v.changes.conflicts + "件" : v.changes.tracked + v.changes.untracked ?
                      "変更 " + (v.changes.tracked + v.changes.untracked) + "件" : "変更なし"}</span>
                  <small>追跡 {v.changes.tracked} ・ 未追跡 {v.changes.untracked}</small></> : "取得不可"}</span>
              </ListRow>)}
              {!match.length && <div className="empty"><h2>{slots.length ? "該当する作業はありません" : "共有されたプロジェクトはありません"}</h2>
                <button className="link" onClick={() => filter(initial)}>絞り込みを解除</button></div>}
            </section>
            {selected && <aside className="panel inspector" aria-label="作業場所の詳細" key={selected}>
              {!wide && <button className="return-list" onClick={close}><ArrowLeft />一覧に戻る</button>}
              <div className="inspector-head"><span>{entry && <><ProjectMark project={{ name: entry.slot.project }} />
                {entry.slot.project}　/　{pcName(entry.slot.pc)}</>}</span>
                <button className="icon" aria-label="詳細を閉じる" onClick={close}><X /></button></div>
              {!entry ? <p>現在の共有一覧にこの場所はありません。</p> : <>
                {!included && <p className="notice" role="status">現在は絞り込み対象外です。</p>}
                <div className="inspector-switch">
                  <button aria-pressed={!tree} onClick={() => showTree(false)}>詳細</button>
                  <button aria-pressed={tree} onClick={() => showTree(true)}><GitGraph />Git ツリー</button>
                </div>
                <h2>{entry.value.title}</h2>
                <small>{entry.source} · 最終受信 {stamp(entry.slot.view!.receivedAt)}</small>
                {tree ? <SharedGraph key={entry.version} generation={generation} slot={entry.slot} now={now} placeId={entry.row.placeId} /> :
                  <Details key={entry.version + entry.slot.source} generation={generation} entry={entry} now={now} />}
              </>}
            </aside>}
          </div>
        </>}
      </>}
    </main>
  </div>;
}

function Details({ entry, generation, now }: { entry: Entry; generation: string; now: number }) {
  const { slot, version, row } = entry;
  const [extra, setExtra] = useState<Extra | null>();
  const [events, setEvents] = useState<History>();
  const [cursor, older] = useState<string | null>(null);
  const [failed, warn] = useState(false);
  const placeId = row.placeId;
  const detail = slot.options.includes("detail"), timeline = slot.options.includes("timeline");
  useEffect(() => {
    if (!slot.online || !detail) return;
    let active = true;
    void command<Extra | null>("read_shared_detail", { generation, slot: slot.slot, version, placeId })
      .then(value => { if (active) setExtra(value); }).catch(() => { if (active) setExtra(null); });
    return () => { active = false; };
  }, [slot.slot, slot.online, version, generation, placeId, detail]);
  useEffect(() => {
    if (!slot.online || !timeline) return;
    let active = true;
    warn(false);
    void command<History>("read_timeline", { generation, slot: slot.slot, version, placeId, cursor }).then(page => {
      if (!active) return;
      setEvents(before => !cursor || !before ? page : { ...page, items: [...before.items, ...page.items] });
    }).catch(() => { if (active) { warn(true); setEvents(undefined); } });
    return () => { active = false; };
  }, [slot.slot, slot.online, version, generation, placeId, timeline, cursor]);
  const v = fromShared(slot.pc, slot.slot, row, extra ?? undefined);
  const expired = events?.expiresAt && Date.parse(events.expiresAt) <= now;
  return <>
    <section className="summary">
      <Priority value={v} />
      <b>{row.task ? stages[v.stage] + "　·　検証 " + results[v.verification] : "未報告"}</b>
      {row.task && <p>{products[row.task.source]} · 版 {row.task.revision} · {stamp(row.task.reportedAt)}</p>}
      {row.missingReport && <p>今回の報告なし</p>}
      {row.stalled && <p>長期停滞</p>}
    </section>
    <section><h3>稼働と進捗</h3>
      {!entry.fresh && <p className="warning">前回の記録です。現在の稼働は不明です。</p>}
      {v.activity.map((a, i) => <p key={i}>{products[a.source]} · {a.child ? "子" : "親"} · {states[a.state]}
        {a.awaitingReply && "・回答待ち"} × {a.count}</p>)}
      {!extra && <small>{!detail ? "稼働の詳細は共有対象外" : !slot.online || extra === null ? "詳細を取得できません" : "詳細を取得中…"}</small>}
      <dl className="reader-fields">{(Object.keys(fieldLabels) as (keyof typeof fieldLabels)[]).map(k => <div key={k}>
        <dt>{fieldLabels[k]}</dt><dd>{row.text?.[k] ?? (slot.fields.includes(k) ? "記録なし・除外" : "共有対象外")}</dd>
      </div>)}</dl>
    </section>
    <section><h3>Git と所在</h3>
      <p><GitResult status={v.git} /> · {reasons[row.git.reason]} · {presence[row.presence]}</p>
      {extra && <p>独自 {extra.ahead ?? "不明"}　遅れ {extra.behind ?? "不明"}</p>}
      {v.changes ? <Changes value={v.changes} /> : <p>変更件数は取得不可</p>}
    </section>
    <section><h3>共有開始後の時系列</h3>
      {!timeline ? <p>時系列は共有対象外</p> : failed || expired ? <p>共有解除・期限切れまたは取得失敗</p> :
        !events?.items.length ? <p>時系列は未取得です。</p> : <>
          {events.items.map(item => <div key={item.id} className="shared-event">
            <small>{stamp(item.at)}</small>
            <b>{{ initial: "共有開始時", gap: "記録に欠落あり", handoff: "引き継ぎ", report: "進捗報告", activity: "稼働の変化", git: "Git の変化" }[item.kind]}</b>
            {item.task && <p>{stages[item.task.stage]} · 版 {item.task.revision} · 検証 {results[item.task.verification]}</p>}
            {item.text?.title && <p>{item.text.title}</p>}
            {item.activity?.map((a, i) => <p key={i}>{products[a.source]} · {states[a.state]} × {a.count}</p>)}
            {item.git && <p>{gitLabels[item.git.state]}</p>}
          </div>)}
          {events.next && <button className="link" disabled={cursor === events.next || !slot.online}
            onClick={() => older(events.next)}>さらに古い記録を表示</button>}
        </>}
    </section>
  </>;
}
