import { useEffect, useState } from "react";
import { ArrowRight, Bell, CircleAlert, Clock3 } from "lucide-react";
import { clock, monthDay, stamp } from "../../board-view/time.ts";
import { products, results, stages } from "../../board-view/labels.ts";
import { titles } from "../../cloud-contract/notices.ts";
import type { SharedNotice } from "../../cloud-contract/reader.ts";
import type { SharedSlot } from "../reader.ts";
import { freshness } from "../freshness.ts";
import { command } from "./monitor.ts";

type Page = { items: SharedNotice[]; next: string | null };
type Scope = { generation: string; now: number; open: (slot: string, place: string) => void };

export function SharedNotices({ slots, pcName, ...scope }: Scope & {
  slots: SharedSlot[]; pcName: (pc: string) => string;
}) {
  const [value, change] = useState("");
  const current = slots.find(s => s.slot === value) ?? slots.find(s => s.view?.noticeHead) ?? slots[0];
  const view = current?.view, head = view?.noticeHead;
  const expired = !!head && Date.parse(head.expiresAt) <= scope.now;
  return <section className="panel reader-notices" aria-label="通知履歴">
    <header>
      <div><h2>通知履歴</h2><small>共有中の記録を最大14日分表示します。開いても既読や進捗は変わりません。</small></div>
      {current && <label>通知元
        <select value={current.slot} onChange={e => change(e.target.value)}>
          {slots.map(s => <option key={s.slot} value={s.slot}>{pcName(s.pc)}　/　{s.project}</option>)}
        </select>
      </label>}
    </header>
    {!current ? <p>共有されたプロジェクトはありません。</p> :
      !current.online ? <p role="status">相手の PC と再接続すると通知を確認できます。</p> :
      !view || Date.parse(view.expiresAt) <= scope.now ? <p>{freshness(current, scope.now)}</p> :
      !head || expired ? <p>{expired ? "通知の保存期限が切れました。" : "この通知元にお知らせはありません。"}</p> :
      <Feed {...scope} slot={current} key={[scope.generation, current.pc, current.generation, view.version, head.id].join("/")} />}
  </section>;
}

function Feed({ generation, now, slot, open }: Scope & { slot: SharedSlot }) {
  const [page, set] = useState<Page>();
  const [unread, only] = useState(false);
  const [busy, wait] = useState(false);
  const [failed, warn] = useState(false);
  const [request, load] = useState<{ cursor: string | null }>({ cursor: null });
  const view = slot.view!;
  useEffect(() => {
    let active = true;
    wait(true);
    warn(false);
    const { cursor } = request;
    void command<Page>("read_notices", { generation, slot: slot.slot, version: view.version, cursor })
      .then(data => {
        if (!active) return;
        set(before => !cursor || !before ? data : { ...data, items: [...before.items, ...data.items] });
      })
      .catch(() => { if (active) { warn(true); set(undefined); } })
      .finally(() => { if (active) wait(false); });
    return () => { active = false; };
  }, [generation, slot.slot, view.version, request]);
  const entries = (page?.items ?? []).filter(n => Date.parse(n.expiresAt) > now);
  const visible = unread ? entries.filter(n => !n.readAt) : entries;
  return <>
    <div className="feed-filter">
      <button aria-pressed={!unread} onClick={() => only(false)}>すべて</button>
      <button aria-pressed={unread} onClick={() => only(true)}>未読のみ</button>
      <small>取得済み {entries.length}件</small>
    </div>
    {visible.map(({ id, signal: s, historyOnly, readAt }) => {
      const row = view.rows.find(r => r.placeId === s.placeId);
      const Icon = s.kind === "verification_failed" || s.kind === "failed" ? CircleAlert : historyOnly ? Clock3 : Bell;
      return <article key={id}>
        <div className="feed-time"><time dateTime={s.occurredAt} title={stamp(s.occurredAt)}>
          {monthDay(s.occurredAt)}　{clock(s.occurredAt)}</time>
          <span className={!readAt ? "shared-from" : ""}>{readAt ? "既読" : "未読"}</span>
        </div>
        <div className="feed-item">
          <h3><Icon />{titles[s.kind]}{historyOnly && <small>履歴のみ</small>}</h3>
          <p><small>発生時</small>　{products[s.source]}{s.revision && <> · 版 {s.revision} · {stages[s.stage!]} · 検証 {results[s.verification!]}</>}</p>
          {row ? <p><small>{freshness(slot, now)}</small>　{row.text?.title ?? row.text?.branch ?? "作業場所"}
            {row.task && <> · 版 {row.task.revision} · {stages[row.task.stage]} · 検証 {results[row.task.verification]}</>}</p> :
            <small>現在の共有一覧にこの場所はありません。</small>}
        </div>
        {row && <button className="secondary" onClick={() => open(slot.slot, s.placeId)}>一覧で開く<ArrowRight /></button>}
      </article>;
    })}
    {busy ? <p role="status">通知を取得中…</p> : failed ? <p role="alert">通知を取得できません。期限や共有条件を確認してください。
      <button className="link" onClick={() => load({ cursor: null })}>先頭を再取得</button></p> :
      !!page && !visible.length && <p>{entries.length ? "取得済みの通知に未読はありません。" : "有効な通知はありません。"}</p>}
    {!busy && page?.next && <button className="link" onClick={() => load({ cursor: page.next })}>以前の通知を取得</button>}
  </>;
}
