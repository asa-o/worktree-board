import { memo, useEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowDown, ArrowLeft, GitBranch, GitCommitHorizontal, GitGraph, GitMerge, Plus, RefreshCw, X } from "lucide-react";
import type { Project, Snapshot } from "../board/model.ts";
import type { Commit, CommitPage } from "../git/graph.ts";
import { api } from "./api.ts";
import { CopyValue } from "./CopyValue.tsx";
import { layoutGraph, rowHeight } from "./graph.ts";
import { Modal } from "./Settings.tsx";
import { MemoButton } from "./Memos.tsx";
import { branchName, clock, stamp } from "./view.ts";
import "./graph.css";

const kinds = { branch: "ブランチ", remote: "リモート追跡", tag: "タグ", detached: "ブランチなし" };
const subject = (commit: Commit) => commit.subject ?? "件名なし・非表示";

const CommitList = memo(function CommitList({ commits, target, selected, select }: {
  commits: Commit[]; target: string | null; selected: string | undefined; select: (id: string) => void;
}) {
  const { paths, nodes, height, width } = useMemo(() => layoutGraph(commits), [commits]);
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
      return <button key={commit.id} id={"commit-" + commit.id} className="commit-line" style={{ paddingLeft: indent, height: rowHeight }}
        onKeyDown={move} onClick={() => select(commit.id)} aria-pressed={commit.id === selected}
        aria-label={[commit.parents.length > 1 && "マージコミット", subject(commit), labels, commit.author].filter(Boolean).join("、")}
        title={[subject(commit), labels, commit.author, stamp(commit.committedAt), commit.id].filter(Boolean).join("\n")}>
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

function CommitDetail({ commit, commits, close, jump, inline, openMemos }: {
  openMemos?: () => void;
  commit: Commit; commits: Commit[]; close: () => void; jump: (id: string) => void; inline?: boolean;
}) {
  const merge = commit.parents.length > 1;
  return <>
    <div className="inspector-head">
      <span>{merge ? <GitMerge /> : <GitCommitHorizontal />}{merge ? "マージコミット" : "コミット"}</span>
      {openMemos && <MemoButton compact open={openMemos} />}
      {inline ? <button className="back-to-tree" autoFocus onClick={close}><ArrowLeft />ツリーに戻る</button> :
        <button className="icon" aria-label="コミットの詳細を閉じる" onClick={close}><X /></button>}
    </div>
    <h2>{subject(commit)}</h2>
    <dl>
      <dt>作成者</dt><dd>{commit.author ?? "不明・非表示"}</dd>
      <dt>コミット日</dt><dd>{stamp(commit.committedAt)}</dd>
      <dt>ID</dt><dd><CopyValue value={commit.id} short={false} /></dd>
    </dl>
    {!!commit.refs.length && <section>
      <h3>このコミットを指す参照</h3>
      <dl>{commit.refs.map((ref, i) => <div key={i} className="ref-pair">
        <dt>{kinds[ref.kind]}</dt><dd><code>{ref.name}</code></dd>
      </div>)}</dl>
    </section>}
    <section>
      <h3>親コミット<span>{commit.parents.length}件</span></h3>
      {commit.parents.map((id, i) => {
        const parent = commits.find(c => c.id === id);
        return <div key={i} className="commit-parent">
          <span>第{i + 1}親</span><CopyValue value={id} />
          {parent && <button type="button" onClick={() => jump(id)}><ArrowDown />{subject(parent)}</button>}
        </div>;
      })}
    </section>
  </>;
}

function focusCommit(id: string) {
  const row = document.getElementById("commit-" + id);
  row?.scrollIntoView({ block: "nearest" });
  row?.focus({ preventScroll: true });
}

function useCommits(path: string | undefined, showFirst: boolean, head?: string) {
  const [request, load] = useState<{ previous?: CommitPage }>({});
  const [page, setPage] = useState<CommitPage>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [at, setAt] = useState("");
  const [selection, select] = useState<string | null>();
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!path) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { previous } = request;
    const offset = previous?.commits.length ?? 0;
    setLoading(true);
    setError("");
    api<CommitPage>(path + "/commits?offset=" + offset, undefined, "GET", signal).then(result => {
      if (signal.aborted) return;
      if (!previous && head && result.commits[0]?.id !== head) {
        setError("先端が変わりました。一覧を再取得してください。");
        return;
      }
      if (previous && previous.version !== result.version) {
        setError("Git の履歴が変わりました。再取得してから続きを表示してください。");
        return;
      }
      setPage(previous ? { ...result, commits: [...previous.commits, ...result.commits] } : result);
      if (!previous) {
        setAt(new Date().toISOString());
        scroller.current?.scrollTo(0, 0);
        select(undefined);
      }
    }).catch(e => { if (!signal.aborted) setError(e.message); })
      .finally(() => { if (!signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [path, head, request]);

  const current = showFirst && selection === undefined ? page?.commits[0] : page?.commits.find(c => c.id === selection);
  function close() {
    select(null);
    if (current) requestAnimationFrame(() => focusCommit(current.id));
  }
  return { page, loading, error, at, current, select, close, load, scroller };
}

type History = ReturnType<typeof useCommits>;

function Notices({ history: { error, page } }: { history: History }) {
  return <>
    {error && <p role="alert" className="notice">{error}{page && " 前回取得した履歴を表示しています。"}</p>}
    {page?.shallow && <p className="notice">浅いクローンのため、手元にある範囲だけを表示しています。</p>}
  </>;
}

function CommitTree({ history, target }: { history: History; target: string | null }) {
  const { page, current, select, scroller, loading, load } = history;
  if (!page) return null;
  return <div className="panel graph-scroll" ref={scroller}>
    <CommitList commits={page.commits} target={target} selected={current?.id} select={select} />
    {page.more && <button className="more-commits" disabled={loading} onClick={() => load({ previous: page })}>
      <ArrowDown />{loading ? "取得中…" : "さらに古いコミットを表示"}
    </button>}
  </div>;
}

export function WorktreeGraph({ snapshot: s }: { snapshot: Snapshot }) {
  const available = s.presence === "registered" && s.worktreeId;
  const history = useCommits(available && s.head ? "worktrees/" + s.worktreeId : undefined, false, s.head ?? undefined);
  const { page, current, loading, load, close, select } = history;
  if (!available) return <p className="notice">作業場所を確認できません。一覧を再取得してください。</p>;
  return <div className="worktree-graph" onKeyDown={event => {
    if (event.key === "Escape" && current) {
      event.preventDefault();
      event.stopPropagation();
      close();
    }
  }}>
    <div className="graph-head">
      <GitBranch /><code>{branchName(s)}</code>
      {s.head && !current && <>
        <small role="status">{loading ? "取得中…" : page && page.commits.length + "件"}</small>
        <button className="icon" aria-label="ツリーを再取得" title="ツリーを再取得" disabled={loading} onClick={() => load({})}>
          <RefreshCw className={loading ? "spin" : ""} />
        </button>
      </>}
    </div>
    {!s.head && <p>コミットはまだありません</p>}
    <Notices history={history} />
    <div hidden={!!current}><CommitTree history={history} target={s.branch} /></div>
    {page && current && <CommitDetail inline key={current.id} commit={current} commits={page.commits} close={close} jump={select} />}
  </div>;
}

export function GitHistory({ project, wide, obscured, register, openMemos }: {
  openMemos: () => void;
  project: Project | undefined; wide: boolean; obscured: boolean; register: () => void;
}) {
  const history = useCommits(project && "repositories/" + project.id, wide);
  const { page, current, loading, at, load, select, close } = history;

  if (!project) return <main>
    <div className="head"><h1>Git 履歴</h1><MemoButton open={openMemos} /></div>
    <div className="empty"><GitGraph /><h2>登録中のプロジェクトはありません</h2>
      <button className="primary" onClick={register}><Plus />プロジェクトを登録</button>
    </div>
  </main>;
  const detail = page && current && <CommitDetail key={current.id} commit={current} commits={page.commits} close={close} openMemos={openMemos}
    jump={id => { select(id); if (wide) focusCommit(id); }} />;
  return <main className="git-history" onKeyDown={e => {
    if (e.key === "Escape" && wide && current) close();
  }}>
    <div className="head">
      <div><h1>Git 履歴</h1><p>{project.name}<span className="slash"> / </span>すべてのブランチとタグ</p></div>
      <div className="actions">
        <small role="status" title={at && stamp(at)}>
          {loading ? "履歴を取得中…" : page && page.commits.length + "件を表示 ・ " + clock(at) + " 取得"}
        </small>
        <MemoButton open={openMemos} />
        <button className="primary" onClick={() => load({})} disabled={loading}>
          <RefreshCw className={loading ? "spin" : ""} />再取得
        </button>
      </div>
    </div>
    <Notices history={history} />
    {page && (page.commits.length ? <div className={current ? "content selected" : "content"}>
      <CommitTree history={history} target={project.target} />
      {detail && (wide ? <aside className="panel inspector" aria-label="コミットの詳細">{detail}</aside> :
        !obscured && <Modal drawer label="コミットの詳細" close={close}><div className="inspector">{detail}</div></Modal>)}
    </div> : <div className="panel empty"><GitGraph /><h2>コミットはまだありません</h2></div>)}
  </main>;
}
