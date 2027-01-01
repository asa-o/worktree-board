import { useEffect, useMemo, useState } from "react";
import { CommitDetail, CommitList } from "../../board-view/Commits.tsx";
import { stamp } from "../../board-view/time.ts";
import type { Graph } from "../../cloud-contract/reader.ts";
import type { SharedSlot } from "../reader.ts";
import { freshness } from "../freshness.ts";
import { command } from "./monitor.ts";

const identity = (slot: SharedSlot) => slot.slot + "/" + slot.view?.version;

export function SharedGraph({ generation, slot, now, placeId = null, other, update }: {
  generation: string; slot: SharedSlot; now: number; placeId?: string | null;
  other?: string[]; update?: (key: string, ids: string[]) => void;
}) {
  const kind = placeId ? "worktreeGraph" : "projectGraph";
  const allowed = slot.options.includes(kind);
  const [page, set] = useState<Graph>();
  const [cursor, more] = useState<string | null>(null);
  const [selected, pick] = useState<string>();
  const [busy, wait] = useState(false);
  const [error, warn] = useState(false);
  const version = slot.view?.version;
  const prefix = slot.slot + "-";
  const expired = !!page && Date.parse(page.expiresAt) <= now;
  const valid = !!version && allowed && !expired && page?.version === version;
  const commits = useMemo(() => valid ? page!.page.commits.map(c => ({
    ...c, subject: c.subject ?? null, author: c.author ?? null, refs: c.refs ?? [],
  })) : [], [page, valid]);
  const current = commits.find(c => c.id === selected);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    if (!allowed || !version || !slot.online) return;
    let active = true;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const until = performance.now() + 90000;
    const query = { slot: slot.slot, version, kind, placeId, cursor };
    wait(true);
    warn(false);
    function load() {
      void command<Graph | null>("read_graph", { generation, query }).then(next => {
        if (!active) return;
        if (!next) {
          if (performance.now() >= until) throw new Error();
          timer = setTimeout(load, 3000);
          return;
        }
        if (next.cursor !== cursor || next.version !== version || next.kind !== kind || next.placeId !== placeId ||
          cursor && (!page || page.root !== next.root || page.next !== cursor)) throw new Error();
        const before = cursor ? page : undefined;
        const joined = [...(before?.page.commits ?? []), ...next.page.commits];
        if (new Set(joined.map(c => c.id)).size !== joined.length) throw new Error();
        set({ ...next, expiresAt: before && before.expiresAt < next.expiresAt ? before.expiresAt : next.expiresAt,
          page: { ...next.page, commits: joined, omitted: (before?.page.omitted ?? 0) + next.page.omitted } });
        wait(false);
      }).catch(() => { if (active) { warn(true); wait(false); } });
    }
    load();
    return () => { active = false; clearTimeout(timer); };
  }, [generation, allowed, version, slot.slot, slot.online, placeId, kind, cursor, attempt]);
  useEffect(() => {
    const key = identity(slot);
    update?.(key, commits.flatMap(c => c.oid ? [c.oid] : []));
    return () => update?.(key, []);
  }, [commits, slot.slot, version]);
  function close() {
    pick(undefined);
    requestAnimationFrame(() => document.getElementById(prefix + "commit-" + selected)?.focus());
  }
  if (!allowed) return <p>履歴は共有対象外です。</p>;
  if (!version || expired) return <p>{expired ? "履歴の保存期限切れ" : "初回受信待ち"}</p>;
  return <section className="reader-graph" onKeyDown={e => {
    if (e.key === "Escape" && current) { e.preventDefault(); close(); }
  }}>
    {valid && <small>{stamp(page.at)} 取得 · {commits.length}件{page.page.shallow && " · 浅い履歴"}
      {!!page.page.omitted && " · 共有から除外 " + page.page.omitted + "項目"}</small>}
    {!slot.online ? <p>相手の PC と切断中です。</p> : busy ? <p role="status">履歴を取得中…</p> :
      error && <p role="alert">未取得・期限切れ、または共有条件が変わりました。
        <button className="link" onClick={() => { more(null); retry(n => n + 1); }}>先頭を再取得</button></p>}
    {valid && <>
      <div className="graph-scroll" hidden={!!current}>
        <CommitList commits={commits} target={slot.view?.rows.find(r => r.main)?.text?.target ?? null}
          prefix={prefix} selected={selected} select={pick} size={44} />
      </div>
      {current && <div className="commit-detail">
        {other && <p>{current.oid && other.includes(current.oid) ? "もう一方の PC にも同じコミットがあります" : "もう一方では未確認"}</p>}
        <CommitDetail shared inline prefix={prefix} commit={current} commits={commits} close={close} jump={pick} />
      </div>}
      {!commits.length && <p>コミットはありません。</p>}
      {page.next && <button className="link" disabled={busy || !slot.online} onClick={() => {
        if (cursor === page.next) retry(n => n + 1); else more(page.next);
      }}>さらに古いコミットを表示</button>}
    </>}
  </section>;
}

export function Comparison({ generation, slots, now, group, pcName, select }: {
  generation: string; slots: SharedSlot[]; now: number; group: string; pcName: (pc: string) => string; select: (id: string) => void;
}) {
  const [names, choose] = useState(["", ""]);
  const [known, remember] = useState<Record<string, string[]>>({});
  const groups = new Map(slots.map(s => [s.group, s.project + " · " + pcName(s.pc)]));
  const current = group || slots[0]?.group;
  const available = slots.filter(s => s.group === current && s.view && Date.parse(s.view.expiresAt) > now);
  const first = available.find(s => s.slot === names[0]) ?? available[0];
  const rest = slots.filter(s => s.pc !== first?.pc && s.view && Date.parse(s.view.expiresAt) > now);
  const second = rest.find(s => s.slot === names[1]) ?? rest[0];
  return <>
    <select aria-label="履歴のプロジェクト" value={current ?? ""} onChange={e => select(e.target.value)}>
      {[...groups].map(([id, name]) => <option key={id} value={id}>{name}</option>)}
    </select>
    {!first && <p>取得可能な履歴がありません。</p>}
    <div className="reader-columns">{[first, second].map((s, i) => {
      if (!s) return null;
      const other = i ? first : second;
      return <article className="panel" key={identity(s)}>
        <select aria-label={"比較する PC " + (i + 1)} value={s.slot} onChange={e => choose(i ? [first!.slot, e.target.value] : [e.target.value, ""])}>
          {(i ? rest : available).map(v => <option key={v.slot} value={v.slot}>{pcName(v.pc)}　/　{v.project}</option>)}
        </select>
        <small>{freshness(s, now)} · 比較先 {s.view?.rows.find(r => r.main)?.text?.target ?? "未設定・非共有"}</small>
        <SharedGraph generation={generation} slot={s} now={now}
          other={other && other.options.includes("oid") ? known[identity(other)] ?? [] : []}
          update={(key, ids) => remember(old => ({ ...old, [key]: ids }))} />
      </article>;
    })}</div>
  </>;
}
