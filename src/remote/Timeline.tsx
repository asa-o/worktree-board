import { useEffect, useState } from "react";
import { allowedEvent, timeline, type Milestone } from "../cloud-contract/progress.ts";
import { products, results, stages, states } from "../board-view/labels.ts";
import { gitLabels } from "../board-view/Reading.tsx";
import { request, ApiError } from "./client.ts";
import { format, type Entry } from "./data.ts";

export function Timeline({ entry, active }: { entry: Entry; active: boolean }) {
  const [count, more] = useState(1);
  const [items, set] = useState<Milestone[]>([]);
  const [next, older] = useState(false);
  const [error, warn] = useState("");
  const { grant, slotId, r } = entry;
  const enabled = grant?.options.includes("timeline");
  useEffect(() => {
    if (!enabled || !grant || !active) return;
    let current = true;
    async function load() {
      if (document.hidden) return;
      const list: Milestone[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < count; ++i) {
        const query: URLSearchParams = new URLSearchParams({ slotId, placeId: r.placeId, ...(cursor && { cursor }) });
        const page = timeline.parse(await request("v2/timeline?" + query));
        if (!current) return;
        if (page.items.some(item => item.placeId !== r.placeId || !allowedEvent(grant!, item))) throw new ApiError(403);
        list.push(...page.items);
        cursor = page.next;
        if (!cursor) break;
      }
      set(list); older(!!cursor); warn("");
    }
    let busy = false;
    const update = () => {
      if (busy) return;
      busy = true;
      void load().catch(e => {
        if (!current) return;
        const expired = e instanceof ApiError && [401, 403, 410].includes(e.code);
        if (expired) { set([]); older(false); }
        warn(expired ? "共有解除または保存期限切れ" : "取得失敗・次の更新で再試行します");
      }).finally(() => { busy = false; });
    };
    update();
    const timer = setInterval(update, 20000);
    document.addEventListener("visibilitychange", update);
    return () => { current = false; clearInterval(timer); document.removeEventListener("visibilitychange", update); };
  }, [entry.key, entry.slot.version, count, enabled, active]);
  if (!enabled) return <small>時系列は{grant ? "共有対象外" : "旧版で取得不可"}</small>;
  return <section className="journal">
    <h3>共有開始後の時系列</h3>
    {error && <p role="alert">{error}</p>}
    {!items.length && !error && <small>未取得・次の同期をお待ちください</small>}
    {items.map(m => <div key={m.id}>
      <small>{format(m.at)} · {{ initial: "共有開始時", report: "進捗報告", handoff: "引き継ぎ", activity: "稼働", git: "Git の変化", gap: "記録に欠落あり" }[m.kind]}</small>
      {m.task && <p>{products[m.task.source]} · 版 {m.task.revision} · {stages[m.task.stage]} · 検証 {results[m.task.verification]}</p>}
      {m.text?.title && <b>{m.text.title}</b>}
      {m.text?.next && <p>次の作業　{m.text.next}</p>}
      {m.text?.checked && <p>確認済み　{m.text.checked}</p>}
      {m.text?.remaining && <p>未確認　{m.text.remaining}</p>}
      {m.activity && (m.detail?.activity ?? m.activity).map((a, i) => <p key={i}>
        {products[a.source]} {states[a.state]}{"awaitingReply" in a && a.awaitingReply ? "・回答待ち" : ""} × {a.count}</p>)}
      {m.git && <p>{gitLabels[m.git.state]} · {m.git.changes ? "変更 " + (m.git.changes.tracked + m.git.changes.untracked) + "件" : "件数不明"}</p>}
    </div>)}
    {next && <button onClick={() => more(count + 1)}>さらに古い記録を表示</button>}
  </section>;
}
