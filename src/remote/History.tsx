import { useEffect, useState } from "react";
import { page, titles, type Notice, type Page } from "../cloud-contract/notices.ts";
import { products, results, stages } from "../board-view/labels.ts";
import { request } from "./client.ts";
import { format, type Entry } from "./data.ts";

export function History({ id, rows, version, open, jump, read, visible = true }: {
  visible?: boolean;
  read?: (id: string) => Promise<void>; id: string; rows: Entry[]; version: string; open: (id: string) => void; jump: (key: string) => void;
}) {
  const [unread, toggle] = useState(false);
  const [items, set] = useState<Notice[]>([]);
  const [detail, show] = useState<Notice>();
  const [next, more] = useState<Page["next"]>(null);
  const [count, extend] = useState(1);
  const [error, warn] = useState("");
  useEffect(() => {
    if (!visible) return;
    let active = true;
    async function load() {
      const list: Notice[] = [];
      let cursor: Page["next"] = null;
      for (let i = 0; i < count; i++) {
        const query = new URLSearchParams(id ? { id } : { ...(unread && { unread: "1" }), ...(cursor ?? {}) });
        const data: Page = page.parse(await request("notices?" + query));
        if (!active) return;
        list.push(...data.items);
        cursor = data.next;
        if (id || !cursor) break;
      }
      if (id) {
        show(list[0]);
        warn(list.length ? "" : "この通知は期限切れか解除済みです。");
      } else {
        set(list); more(cursor); warn(""); show(undefined);
      }
    }
    void load().catch(() => {
      if (!active) return;
      set([]); show(undefined); more(null); warn("通知を読み込めませんでした。");
    });
    return () => { active = false; };
  }, [id, unread, version, count, visible]);
  if (!visible) return null;
  const item = detail?.id === id ? detail : undefined;
  const key = item?.deviceId + "/" + item?.slotId + "/" + item?.signal?.placeId;
  const entry = rows.find(e => e.key === key);

  return <section className="stack">
    <div className="line"><h2>通知履歴</h2>
      {id ? <button onClick={() => open("")}>通知一覧へ</button> :
        <button aria-pressed={unread} onClick={() => { toggle(!unread); extend(1); }}>未読のみ</button>}</div>
    {error && <p role="alert">{error}</p>}
    {item && <article><small>発生時　{format(item.occurredAt)}</small>
      <h2>{titles[item.kind]}</h2>
      {item.signal && <p>{products[item.signal.source]} {item.signal.stage && " · 版 " + item.signal.revision +
        " · " + stages[item.signal.stage] + " · 検証 " + results[item.signal.verification!]}</p>}
      <small>受理　{format(item.createdAt)}{item.historyOnly && " · 履歴のみ"}</small>
      {read && !item.readAt && <button onClick={() => read(item.id).catch(() => warn("既読にできませんでした。"))}>既読にする</button>}
      {entry ? <><h3>現在　{entry.group} / {entry.pc.name}</h3>
        {item.signal?.taskId && item.signal.taskId !== entry.r.task?.taskId && <p>この場所の現在の作業は発生時と異なります。</p>}
        <p>{entry.r.task && "版 " + entry.r.task.revision + " · "}{stages[entry.r.task?.stage ?? "unreported"]} · 検証 {results[entry.r.task?.verification ?? "unreported"]}</p>
        <button id={"current-" + id} className="primary" onClick={() => jump(key)}>現在の作業を見る</button></> :
        item.slotId && <p>現在の一覧にこの作業場所はありません。</p>}
    </article>}
    {!id && !items.length && <p>表示する通知はありません。</p>}
    {!id && items.map(n => <button id={"notice-" + n.id} className="line notice" onClick={() => open(n.id)} key={n.id}>
      <span>{!n.readAt && <b>未読　</b>}{titles[n.kind]}</span><small>{format(n.createdAt)}</small></button>)}
    {!id && next && <button onClick={() => extend(n => n + 1)}>さらに読み込む</button>}
  </section>;
}
