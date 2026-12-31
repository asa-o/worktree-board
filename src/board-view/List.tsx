import { useEffect, useState, useSyncExternalStore, type KeyboardEvent, type ReactNode } from "react";
import { CircleHelp, GitBranch, type LucideIcon } from "lucide-react";
import { MainBadge, Priority } from "./Reading.tsx";
import { clock, monthDay, stamp } from "./time.ts";
import type { Reading } from "./model.ts";
import { scopes } from "./labels.ts";

function media(query: string) {
  const condition = matchMedia(query);
  return {
    subscribe(render: () => void) {
      condition.addEventListener("change", render);
      return () => condition.removeEventListener("change", render);
    },
    matches: () => condition.matches,
  };
}
export const wideScreen = media("(min-width: 1201px)");
type Motion = "auto" | "on" | "off";
function loadMotion(animateOnOpen: boolean): Motion {
  if (animateOnOpen) return "on";
  try {
    const motion = localStorage.getItem("board.motion");
    if (motion === "on" || motion === "off") return motion;
  } catch { /* 保存できない場合は端末の設定を使う。 */ }
  return "auto";
}

export function useMotion(connected: boolean, animateOnOpen = false) {
  const [reduceMotion] = useState(() => media("(prefers-reduced-motion: reduce)"));
  const reduced = useSyncExternalStore(reduceMotion.subscribe, reduceMotion.matches);
  const [motion, setMotion] = useState(() => loadMotion(animateOnOpen));
  const animate = motion === "auto" ? !reduced : motion === "on";
  useEffect(() => {
    if (!connected) return;
    try { localStorage.setItem("board.motion", motion); } catch { /* このタブでは切り替えられる。 */ }
  }, [connected, motion]);
  return { animate, motion, setMotion, reduced };
}

export function Brand() {
  return <div className="brand"><GitBranch />Worktree Board</div>;
}

export function ProjectMark({ project }: { project: { name: string } }) {
  const color = project.name.codePointAt(0)! % 5;
  return <span className={"mark color" + color} aria-hidden="true">{[...project.name][0]?.toUpperCase()}</span>;
}

export function Metric({ label, count, index, Icon, selected, choose }: {
  label: string; count: number | string; index: number; Icon: LucideIcon; selected: boolean; choose: () => void;
}) {
  return <button aria-pressed={selected} onClick={choose}>
    <span>{label}<b>{count}</b></span>
    <span className={"tile color" + index}><Icon /></span>
  </button>;
}

export function ListInfo({ history = false, count, total, selected, choose, motion }: {
  history?: boolean; count: number; total: number; selected: string; choose: (scope: typeof scopes[number]) => void;
  motion?: ReturnType<typeof useMotion>;
}) {
  const [explain, setExplain] = useState(false);
  return <>
    <div className="list-info">
      <span role="status">{count}件を表示　/　全 {total}件</span>
      <button className="order-help" aria-expanded={explain} aria-controls="order-guide" onClick={() => setExplain(!explain)}>
        <CircleHelp />優先順位の基準
      </button>
      {!history && motion && <label className="motion-setting">状態の動き
        <select value={motion.motion} onChange={e => motion.setMotion(e.target.value as Motion)}>
          <option value="auto">自動（{motion.reduced ? "オフ" : "オン"}）</option>
          <option value="on">オン</option>
          <option value="off">オフ</option>
        </select>
      </label>}
      <div className="scope" role="group" aria-label="作業場所の種類">
        {scopes.map(scope => <button key={scope} aria-pressed={scope === selected}
          onClick={() => choose(scope)}>{scope}</button>)}
      </div>
    </div>
    <div id="order-guide" hidden={!explain}>
      <p>要確認の理由から、各行に当てはまる最も高い順位を自動で付けます。</p>
      <ol>
        <li>競合・複数セッションの同時稼働・検証失敗</li>
        <li>回答待ち・操作待ち・承認要求・レビューなどの判断待ち・取り込み待ち</li>
        <li>Git の状態や報告との食い違い</li>
        <li>報告なし・長期停滞・更新途絶</li>
      </ol>
      <p>「要確認を優先」では、同じ順位なら{history ? "記録" : "最終活動"}が新しい順に並び、要確認のない行は最後に並びます。</p>
    </div>
  </>;
}

export function Labels({ candidates = false, history = false }: { candidates?: boolean; history?: boolean }) {
  return <div className={candidates ? "grid labels candidate-labels" : "grid labels"}>
    <span>機能名 / ブランチ</span><span>担当 / 段階</span>
    <span>取り込み / 先端</span><span>未コミット</span><span>{history ? "記録" : "最終活動"}</span>
  </div>;
}

export function ListRow({ value, id, selected, choose, caption, project, children, shared = false }: {
  value: Reading; id: string; selected: boolean; choose: () => void; caption?: ReactNode;
  project: string; children: ReactNode; shared?: boolean;
}) {
  const { main, at } = value;
  function move(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const current = event.currentTarget.closest(".candidate-row") ?? event.currentTarget;
    const next = event.key === "ArrowUp" ? current.previousElementSibling : current.nextElementSibling;
    if (next instanceof HTMLButtonElement) next.focus();
    else next?.querySelector<HTMLButtonElement>(".row")?.focus();
  }
  return <button id={id} className={"grid row" + (main ? " main-tree" : "") + (shared ? " work-row" : "")}
    aria-pressed={selected} onClick={event => {
      choose();
      if (event.detail === 0 && wideScreen.matches()) {
        requestAnimationFrame(() => document.querySelector<HTMLButtonElement>(".inspector-head .icon")?.focus());
      }
    }} onKeyDown={move}>
    <span className="feature">
      <small className={!caption && !main ? "mobile" : "caption"}>
        {main && <MainBadge />}{caption ?? "機能名"}
      </small>
      <strong>{value.title}</strong>
      <span className="branch"><ProjectMark project={{ name: project }} />
        <span>{project}{value.git !== "bare" && value.branch && <><span className="slash"> / </span><code>{value.branch}</code></>}</span>
      </span>
      <Priority value={value} />
    </span>
    {children}
    {at ? <time className="row-time" dateTime={at} title={value.basis + " " + stamp(at)}>
      <span>{monthDay(at)}</span> {clock(at)}
    </time> : <span className="row-time" title="活動日時が不明です">—</span>}
  </button>;
}
