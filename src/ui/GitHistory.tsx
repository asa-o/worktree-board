import { CommitList, CommitDetail } from "../board-view/Commits.tsx";
import { useEffect, useEffectEvent, useRef, useState, type ReactNode } from "react";
import { ArrowDown, GitBranch, GitGraph, Plus, RefreshCw } from "lucide-react";
import type { Project, Snapshot } from "../board/model.ts";
import type { CommitPage } from "../git/graph.ts";
import { Modal } from "./Projects.tsx";
import { branchName, clock, stamp } from "./view.ts";
import "./graph.css";

function focusCommit(id: string) {
  const row = document.getElementById("commit-" + id);
  row?.scrollIntoView({ block: "nearest" });
  row?.focus({ preventScroll: true });
}

export type ReadCommits = (scope: string | Snapshot, offset: number, version: string | undefined, signal: AbortSignal) => Promise<CommitPage>;

function useCommits(read: ReadCommits, scope: string | Snapshot | undefined, showFirst: boolean) {
  const id = typeof scope === "string" ? scope : scope?.worktreeId;
  const head = typeof scope === "string" ? null : scope?.head;
  const fetchPage = useEffectEvent((offset: number, version: string | undefined, signal: AbortSignal) =>
    read(scope!, offset, version, signal));
  const [request, load] = useState<{ previous?: CommitPage }>({});
  const [page, setPage] = useState<CommitPage>();
  const [error, setError] = useState("");
  const [loading, setLoading] = useState(true);
  const [at, setAt] = useState("");
  const [selection, select] = useState<string | null>();
  const scroller = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    const { signal } = controller;
    const { previous } = request;
    const offset = previous?.commits.length ?? 0;
    setLoading(true);
    setError("");
    fetchPage(offset, previous?.version, signal).then(result => {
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
  }, [id, head, request]);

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

export function WorktreeGraph({ snapshot: s, read }: { snapshot: Snapshot; read: ReadCommits }) {
  const available = s.presence === "registered" && s.worktreeId;
  const history = useCommits(read, available && s.head ? s : undefined, false);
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

export function GitHistory({ project, wide, obscured, register, read, memos }: {
  read: ReadCommits; memos?: (compact: boolean) => ReactNode;
  project: Project | undefined; wide: boolean; obscured: boolean; register: () => void;
}) {
  const history = useCommits(read, project?.id, wide);
  const { page, current, loading, at, load, select, close } = history;

  if (!project) return <main>
    <div className="head"><h1>Git 履歴</h1>{memos?.(false)}</div>
    <div className="empty"><GitGraph /><h2>登録中のプロジェクトはありません</h2>
      <button className="primary" onClick={register}><Plus />プロジェクトを登録</button>
    </div>
  </main>;
  const detail = page && current && <CommitDetail key={current.id} commit={current} commits={page.commits} close={close} actions={memos?.(true)}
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
        {memos?.(false)}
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
