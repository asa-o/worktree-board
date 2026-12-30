import { memo, useMemo, type KeyboardEvent, type ReactNode } from "react";
import { ArrowDown, ArrowLeft, GitCommitHorizontal, GitMerge, X } from "lucide-react";
import type { Commit } from "../git/graph.ts";
import { CopyValue } from "./CopyValue.tsx";
import { layoutGraph, rowHeight } from "./graph.ts";
import "./commits.css";

const date = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "long" });
const stamp = (at: string) => date.format(new Date(at));
type Display = Commit & { oid?: string | undefined };
const kinds = { branch: "ブランチ", remote: "リモート追跡", tag: "タグ", detached: "ブランチなし" };
const subject = (commit: Commit) => commit.subject ?? "件名なし・非表示";

export const CommitList = memo(function CommitList({ commits, target, selected, select, prefix = "", size = rowHeight }: {
  prefix?: string; size?: number; commits: Display[]; target: string | null; selected: string | undefined; select: (id: string) => void;
}) {
  const { paths, nodes, height, width } = useMemo(() => layoutGraph(commits, size), [commits, size]);
  function move(event: KeyboardEvent<HTMLButtonElement>) {
    if (event.key !== "ArrowUp" && event.key !== "ArrowDown") return;
    event.preventDefault();
    const button = event.currentTarget;
    const next = event.key === "ArrowUp" ? button.previousElementSibling : button.nextElementSibling;
    if (next instanceof HTMLButtonElement) next.focus();
  }
  return <div className="commit-list" style={{ minWidth: width + 128 }} role="group" aria-label="コミット一覧">
    <svg aria-hidden="true" style={{ width, height }} fill="none" strokeWidth={2}>
      {paths.map(({ d, color }, i) => <path key={i} d={d} stroke={color} />)}
      {nodes.map(({ x, y, color }, i) => commits[i]!.parents.length > 1 ?
        <g key={i}>
          <circle cx={x} cy={y} r="4" fill="#fff" stroke={color} />
          <circle cx={x} cy={y} r="1.6" fill={color} />
        </g> : <circle key={i} cx={x} cy={y} r="3.5" fill={color} />)}
    </svg>
    {commits.map((commit, i) => {
      const { indent, color } = nodes[i]!;
      const preferred = commit.refs.find(ref => ref.kind === "branch" && ref.name === target);
      const refs = preferred ? [preferred, ...commit.refs.filter(ref => ref !== preferred)] : commit.refs;
      const labels = refs.map(ref => ref.name).join("、");
      return <button key={commit.id} id={prefix + "commit-" + commit.id} className="commit-line" style={{ paddingLeft: indent, height: size }}
        onKeyDown={move} onClick={() => select(commit.id)} aria-pressed={commit.id === selected}
        aria-label={[commit.parents.length > 1 && "マージコミット", subject(commit), labels, commit.author].filter(Boolean).join("、")}
        title={[subject(commit), labels, commit.author, stamp(commit.committedAt), prefix ? commit.oid : commit.id].filter(Boolean).join("\n")}>
        <span className="commit-caption">
          <span className="commit-message">
            <span className="commit-subject">{subject(commit)}</span>
            {!!refs.length && <span className="commit-refs">
              {refs.slice(0, 2).map((ref, j) => <span key={j} className={ref === preferred ? "commit-ref preferred" : "commit-ref"}
                title={kinds[ref.kind] + "　" + ref.name} style={{ backgroundColor: color + "38" }}>
                {ref.kind === "tag" && "タグ "}{ref.name}
              </span>)}
              {refs.length > 2 && <small>+{refs.length - 2}</small>}
            </span>}
          </span>
          {commit.author && <span className="commit-author">{commit.author}</span>}
        </span>
      </button>;
    })}
  </div>;
});

export function CommitDetail({ commit, commits, close, jump, inline, actions, shared, prefix = "" }: {
  actions?: ReactNode; shared?: boolean; prefix?: string;
  commit: Display; commits: Display[]; close: () => void; jump: (id: string) => void; inline?: boolean;
}) {
  const merge = commit.parents.length > 1;
  return <>
    <div className="inspector-head">
      <span>{merge ? <GitMerge /> : <GitCommitHorizontal />}{merge ? "マージコミット" : "コミット"}</span>
      {actions}
      {inline ? <button className="back-to-tree" autoFocus onClick={close}><ArrowLeft />ツリーに戻る</button> :
        <button className="icon" aria-label="コミットの詳細を閉じる" onClick={close}><X /></button>}
    </div>
    <h2>{subject(commit)}</h2>
    <dl>
      <dt>作成者</dt><dd>{commit.author ?? "不明・非表示"}</dd>
      <dt>コミット日</dt><dd>{stamp(commit.committedAt)}</dd>
      <dt>ID</dt><dd>{shared && !commit.oid ? "共有対象外" : <CopyValue value={commit.oid ?? commit.id} short={false} />}</dd>
    </dl>
    {!!commit.refs.length && <section>
      <h3>このコミットを指す参照</h3>
      <dl>{commit.refs.map((ref, i) => <div key={i} className="ref-pair">
        <dt>{kinds[ref.kind]}{shared && ref.kind === "remote" && "（この PC が最後に取得した状態）"}</dt><dd><code>{ref.name}</code></dd>
      </div>)}</dl>
    </section>}
    <section>
      <h3>親コミット<span>{commit.parents.length}件</span></h3>
      {commit.parents.map((id, i) => {
        const parent = commits.find(c => c.id === id);
        return <div key={i} className="commit-parent">
          <span>第{i + 1}親</span>{shared ? parent?.oid && <CopyValue value={parent.oid} /> : <CopyValue value={id} />}
          {!parent && shared && <small>未取得・浅い履歴の境界</small>}
          {parent && <button id={prefix + "parent-" + i} type="button" aria-label={shared ? "親" + (i + 1) + " " + subject(parent) : undefined} onClick={() => jump(id)}><ArrowDown />{subject(parent)}</button>}
        </div>;
      })}
    </section>
  </>;
}
