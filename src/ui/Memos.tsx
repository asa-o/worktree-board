import { memo, useEffect, useEffectEvent, useLayoutEffect, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { ArrowRightLeft, Copy, Ellipsis, NotebookPen, Pin, Plus, Search, Trash2, X } from "lucide-react";
import Markdown from "react-markdown";
import breaks from "remark-breaks";
import type { Memo, Project } from "../board/model.ts";
import { Modal } from "./Projects.tsx";
import { stamp } from "./view.ts";
import "./memos.css";

export function MemoButton({ open, compact = false }: { open: () => void; compact?: boolean }) {
  return <button className={compact ? "memo-link" : "secondary"} onClick={open} aria-haspopup="dialog"
    aria-label={compact ? "このプロジェクトのメモ" : "メモ"}><NotebookPen />メモ</button>;
}

const formatted = new Intl.DateTimeFormat("ja-JP", { dateStyle: "medium", timeStyle: "short" });
const normalize = (value: string) => value.normalize("NFKC").toLowerCase();

export interface MemoActions {
  list: (project: string | null, signal: AbortSignal) => Promise<Memo[]>;
  change: (project: string | null, change: object) => Promise<Memo[]>;
  open?: (href: string) => Promise<void>;
}

const MemoBody = memo(function MemoBody({ body, open }: { body: string; open: MemoActions["open"] }) {
  const [error, warn] = useState("");
  const ref = useRef<HTMLDivElement>(null);
  const [long, setLong] = useState(false);
  const [expanded, expand] = useState(false);
  useLayoutEffect(() => {
    const el = ref.current!;
    const measure = () => setLong(el.scrollHeight > 144);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [body]);
  // フォーカスで全文表示に切り替えても、クリック中のリンクを作り直さない。
  const rendered = useMemo(() => (
    <Markdown remarkPlugins={[breaks]} components={{
      img: ({ alt }) => <span>［画像　{alt}］</span>,
      a: ({ href, children }) => href && /^https?:\/\//i.test(href)
        ? <a href={href} rel="noreferrer" target="_blank" onClick={open && (event => {
          event.preventDefault();
          void open(href).catch(() => warn("リンクを開けませんでした。"));
        })}>{children}</a> : <span>{children}</span>,
    }}>{body}</Markdown>
  ), [body, open]);
  return <>
    <div className="memo-markdown" ref={ref} data-folded={long && !expanded} onFocus={() => expand(true)}>
      {rendered}
    </div>
    {error && <p role="alert">{error}</p>}
    {long && <button className="memo-text" aria-expanded={expanded} onClick={() => expand(!expanded)}>
      {expanded ? "折りたたむ" : "全文を表示"}</button>}
  </>;
});

type Action = { id: string; mode: "menu" | "edit" | "delete" | "move" };
type Destination = { id: string; name: string };

function Scope({ options, label, value, change, disabled = false }: {
  options: Destination[]; label: string; value: string; change: (value: string) => void; disabled?: boolean;
}) {
  return <label className="memo-scope">{label}
    <select value={value} onChange={e => change(e.target.value)} disabled={disabled}>
      {options.map(o => <option key={o.id} value={o.id}>{o.name}</option>)}
    </select>
  </label>;
}

function shortcut(event: KeyboardEvent<HTMLTextAreaElement>, save: () => void) {
  if (event.key === "Enter" && event.ctrlKey && !event.nativeEvent.isComposing) {
    event.preventDefault();
    save();
  }
}

export function Memos({ initial, projects, close, actions, onDirty }: {
  actions: MemoActions; onDirty?: (value: boolean) => void;
  initial: string; projects: Project[]; close: () => void;
}) {
  const [scope, setScope] = useState(initial);
  const [items, setItems] = useState<Memo[]>();
  const [query, search] = useState("");
  const [draft, write] = useState("");
  const [edit, revise] = useState("");
  const [action, select] = useState<Action>();
  const [destination, move] = useState("");
  const [busy, setBusy] = useState(false);
  const [message, report] = useState("");
  const [error, warn] = useState("");
  const [currentEdit, showCurrent] = useState<Memo | null>();
  const [moved, setMoved] = useState<Destination>();
  const [discard, confirmDiscard] = useState(false);
  const [retry, reload] = useState(0);
  const input = useRef<HTMLTextAreaElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const read = useEffectEvent(actions.list);
  const options = [{ id: "", name: "全体メモ" }, ...projects.filter(p => !p.id.startsWith("repo_pending_")).map(p => ({
    id: p.id, name: p.name + (p.monitoring ? "" : "（停止）"),
  }))];
  const current = options.find(o => o.id === scope);
  const others = options.filter(o => o.id !== scope);
  const editing = action?.mode === "edit" ? items?.find(item => item.id === action.id) : undefined;
  const dirty = !!draft || (!!editing && edit !== editing.body);
  const visible = useMemo(() => {
    if (!query.trim()) return items;
    const words = normalize(query).trim().split(/\s+/);
    return items?.filter(item => {
      const text = normalize(item.body);
      return words.every(word => text.includes(word));
    });
  }, [items, query]);

  useLayoutEffect(() => { input.current?.focus(); }, []);
  useLayoutEffect(() => { onDirty?.(dirty); }, [dirty, onDirty]);
  useLayoutEffect(() => () => onDirty?.(false), [onDirty]);
  useEffect(() => {
    if (!dirty) return;
    const preventLoss = (event: BeforeUnloadEvent) => event.preventDefault();
    window.addEventListener("beforeunload", preventLoss);
    return () => window.removeEventListener("beforeunload", preventLoss);
  }, [dirty]);

  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    read(scope || null, signal).then(data => {
      if (!signal.aborted) setItems(data);
    }).catch(e => { if (!signal.aborted) warn(e.message); });
    return () => controller.abort();
  }, [scope, retry]);

  function resetAction() {
    showCurrent(undefined);
    select(undefined);
    setMoved(undefined);
    report("");
    warn("");
  }
  function switchTo(id: string) {
    if (id === scope) return;
    setScope(id);
    setItems(undefined);
    search("");
    resetAction();
  }
  function dismiss() {
    if (busy) return;
    if (discard) confirmDiscard(false);
    else if (dirty) confirmDiscard(true);
    else close();
  }
  async function save(command: object, item?: Memo) {
    if (busy || !items || !current) return false;
    setBusy(true);
    warn("");
    report("");
    setMoved(undefined);
    try {
      const target = item ? { id: item.id, revision: item.revision } : {};
      setItems(await actions.change(scope || null, { ...command, ...target }));
      select(undefined);
      showCurrent(undefined);
      return true;
    } catch (e) {
      warn((e as Error).message);
      if (item && editing) {
        const latest = await actions.list(scope || null, new AbortController().signal).catch(() => undefined);
        if (latest) {
          const found = latest.find(m => m.id === item.id);
          if (found?.revision !== item.revision) showCurrent(found ?? null);
        }
      }
      return false;
    } finally { setBusy(false); }
  }
  async function add() {
    if (editing || !draft.trim() || !await save({ action: "add", body: draft })) return;
    write("");
    search("");
    report("追加しました");
    list.current?.scrollTo(0, 0);
    input.current?.focus();
  }
  async function update(item: Memo) {
    if (currentEdit === undefined && edit.trim() && await save({ action: "edit", body: edit }, item)) report("保存しました");
  }
  async function copy(item: Memo) {
    resetAction();
    try {
      await navigator.clipboard.writeText(item.body);
      report("Markdown をコピーしました");
    } catch { warn("コピーできませんでした。「編集」から原文を選択してコピーできます。"); }
  }

  return <Modal className="memos" label="メモ" close={dismiss}>
    <header>
      <h2><NotebookPen />メモ</h2>
      <button className="icon" aria-label="メモを閉じる" onClick={dismiss}><X /></button>
    </header>
    <div className="memo-compose">
      <Scope label="保存先" options={current ? options : [...options, { id: scope, name: "保存先を確認できません" }]}
        value={scope} change={switchTo} disabled={busy || !!editing} />
      <div className="memo-input">
        <textarea ref={input} rows={3} aria-label="新しいメモ" placeholder="思いついたこと、気づいたことを書く…"
          readOnly={busy || !!editing} value={draft} onChange={e => write(e.target.value)} onKeyDown={e => shortcut(e, add)} />
        <div className="memo-row">
          <small>Markdown 対応</small>
          <small className="memo-key">Ctrl + Enter</small>
          <button className="primary" disabled={busy || !!editing || !items || !current || !draft.trim()} onClick={add}>
            <Plus />追加</button>
        </div>
      </div>
      {draft.length > 3800 && <small className={draft.length > 4000 ? "warning" : ""}>{draft.length} / 4,000</small>}
    </div>
    <div className="memo-search">
      <strong>{!current ? "保存先がありません" : scope ? current.name + "のメモ" : "全体メモ"} <small>{visible?.length ?? 0}件</small></strong>
      <div className="search"><Search /><input type="search" aria-label="メモを検索" placeholder="メモを検索"
        disabled={busy || !!editing || !items} value={query} onChange={e => { search(e.target.value); resetAction(); }} /></div>
    </div>
    {error && <p role="alert" className="warning">{error} {!items &&
      <button className="memo-text" onClick={() => { warn(""); reload(n => n + 1); }}>再試行</button>}</p>}
    {(message || moved) && <p role="status">{moved ? <>{moved.name}に移動しました　
      <button className="memo-text" onClick={() => switchTo(moved.id)}>表示</button></> : message}</p>}
    <div className="memo-list" ref={list}>
      {!items && !error && <p>読み込み中…</p>}
      {visible?.length === 0 && <p>{items?.length ? "一致するメモはありません" : "まだメモはありません"}</p>}
      {visible?.map(item => {
        const { id, pinned, body, updatedAt } = item;
        const mode = action?.id === id ? action.mode : undefined;
        const pin = pinned ? "ピン留めを解除" : "ピン留め";
        const locked = busy || !!editing;
        return <article key={id} className="memo-item">
          <div className="memo-row">
            <button className="icon" title={pin} aria-label={pin} aria-pressed={pinned} disabled={locked}
              onClick={() => save({ action: "pin", pinned: !pinned }, item)}><Pin /></button>
            <time dateTime={updatedAt} title={stamp(updatedAt)}>更新 {formatted.format(new Date(updatedAt))}</time>
            <button className="memo-text" disabled={locked} onClick={() => {
              resetAction(); revise(body); select({ id, mode: "edit" });
            }}>編集</button>
            <button className="icon" aria-label="その他の操作" aria-expanded={mode === "menu"} disabled={locked}
              onClick={() => { resetAction(); if (!mode) select({ id, mode: "menu" }); }}><Ellipsis /></button>
          </div>
          {mode === "menu" && <div className="memo-tools">
            <button onClick={() => copy(item)}><Copy />Markdown をコピー</button>
            {others.length > 0 && <button onClick={() => { move(others[0]!.id); select({ id, mode: "move" }); }}>
              <ArrowRightLeft />移動</button>}
            <button className="warning" onClick={() => select({ id, mode: "delete" })}><Trash2 />削除</button>
          </div>}
          {mode === "edit" ? <div className="memo-edit">
            {currentEdit !== undefined && <div className="notice">
              {currentEdit ? <>現在の版 {currentEdit.revision}<pre>{currentEdit.body}</pre></> : "元のメモは移動または削除されました。"}
              <button type="button" className="memo-text" disabled={busy || !!draft} onClick={() => {
                write(edit);
                resetAction();
                input.current?.focus();
              }}>新しいメモの入力欄に移す</button>
            </div>}
            <textarea autoFocus rows={5} aria-label="メモを編集" readOnly={busy} value={edit}
              onChange={e => revise(e.target.value)} onKeyDown={e => shortcut(e, () => update(item))} />
            <div className="memo-row">
              {edit.length > 3800 && <small className={edit.length > 4000 ? "warning" : ""}>{edit.length} / 4,000</small>}
              <button disabled={busy} onClick={resetAction}>キャンセル</button>
              <button className="primary" disabled={busy || currentEdit !== undefined || !edit.trim()} onClick={() => update(item)}>保存</button>
            </div>
          </div> : <MemoBody body={body} open={actions.open} />}
          {mode === "move" && <div className="memo-tools">
            <Scope label="移動先" options={others} value={destination} change={move} disabled={busy} />
            <button disabled={busy} onClick={resetAction}>キャンセル</button>
            <button className="primary" disabled={busy || !others.some(o => o.id === destination)} onClick={async () => {
              if (await save({ action: "move", destination: destination || null }, item)) {
                setMoved(others.find(o => o.id === destination));
              }
            }}>移動する</button>
          </div>}
          {mode === "delete" && <div className="memo-tools">
            このメモを削除しますか？
            <button disabled={busy} onClick={resetAction}>キャンセル</button>
            <button className="danger" disabled={busy} onClick={() => save({ action: "delete" }, item)}>削除する</button>
          </div>}
        </article>;
      })}
    </div>
    {discard && <Modal label="未保存のメモ" close={() => confirmDiscard(false)}>
      <header><h2>入力した内容を破棄しますか？</h2></header>
      <footer><button className="secondary" onClick={() => confirmDiscard(false)}>入力を続ける</button>
        <button className="danger" onClick={close}>破棄して閉じる</button></footer>
    </Modal>}
  </Modal>;
}
