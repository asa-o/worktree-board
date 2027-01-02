import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type MouseEvent, type ReactNode } from "react";
import { FolderGit2, FolderOpen, Plus, Settings2, X } from "lucide-react";
import type { BoardRow, Project, Recheck } from "../board/model.ts";

export interface ProjectActions {
  pick: (signal: AbortSignal) => Promise<{ path: string | null }>;
  add: (project: { path: string; name?: string; target?: string; localOnly?: boolean }) => Promise<void>;
  edit: (project: Project, patch: { monitoring: false } | { path?: string; name: string; target: string | null; localOnly: boolean }) => Promise<void>;
  override: (row: BoardRow, target: string | null) => Promise<void>;
  recheck: (row: BoardRow) => Promise<Recheck>;
}

function onBackdrop(event: MouseEvent<HTMLDialogElement>) {
  if (event.target !== event.currentTarget) return false;
  const r = event.currentTarget.getBoundingClientRect();
  return event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom;
}

export function Modal({ label, children, close, drawer = false, className = "settings" }: {
  label: string; children: ReactNode; close: () => void; drawer?: boolean; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const pressedBackdrop = useRef(false);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog className={drawer ? "drawer" : className} ref={ref} aria-label={label}
    onCancel={event => { event.preventDefault(); close(); }}
    onPointerDownCapture={event => {
      pressedBackdrop.current = event.isPrimary && event.button === 0 && onBackdrop(event);
    }}
    onPointerCancel={() => { pressedBackdrop.current = false; }}
    onClick={event => {
      const dismiss = pressedBackdrop.current && onBackdrop(event);
      pressedBackdrop.current = false;
      if (dismiss) close();
    }}>{children}</dialog>;
}

function Target({ project, value, label }: {
  project: Project; value: string | null | undefined; label: string;
}) {
  const list = useId();
  return <label>{label}
    <input name="target" list={list} placeholder="未設定" defaultValue={value ?? ""} autoComplete="off" />
    <datalist id={list}>{project.candidates.map(name => <option key={name} value={name} />)}</datalist>
  </label>;
}

export function Override({ project, row, save, busy }: { project: Project; row: BoardRow; save: ProjectActions["override"]; busy: boolean }) {
  const [message, setMessage] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = new FormData(event.currentTarget).get("target")?.toString().trim() || null;
    setMessage("保存中…");
    try {
      await save(row, target);
      setMessage("保存しました。");
    } catch (error) { setMessage((error as Error).message); }
  }
  return <details className="override">
    <summary>比較先を変更</summary>
    <form onSubmit={submit}>
      <Target project={project} value={project.overrides[row.id]} label="この作業場所の比較先" />
      <p>空欄でブランチの親設定またはプロジェクトの既定値に戻ります。</p>
      <button disabled={busy} className="secondary">保存して再取得</button>
      <p role="status">{message}</p>
    </form>
  </details>;
}

export const emptyRegistration = { path: "", name: "", target: "", localOnly: false };
type Draft = typeof emptyRegistration;

function useFolder(pick: ProjectActions["pick"], setMessage: (message: string) => void) {
  const [picker, setPicker] = useState<AbortController>();
  const pathId = useId();
  useEffect(() => () => picker?.abort(), [picker]);
  async function browse(change: (path: string) => void) {
    const controller = new AbortController();
    setPicker(controller);
    setMessage("");
    try {
      const { path } = await pick(controller.signal);
      if (path && !controller.signal.aborted) change(path);
    } catch (error) {
      if (!controller.signal.aborted) setMessage((error as Error).message);
    } finally { if (!controller.signal.aborted) setPicker(undefined); }
  }
  function field(label: string, path: string, change: (path: string) => void, working: boolean) {
    return <div className="folder-field">
      <label htmlFor={pathId}>{label}</label>
      <input id={pathId} required name="path" value={path} readOnly={!!picker || working} autoComplete="off"
        onChange={e => change(e.target.value)} placeholder="D:\サンプル\日記" />
      <button className="secondary" type="button" disabled={!!picker || working} onClick={() => browse(change)}>
        <FolderOpen />{picker ? "選択中…" : "フォルダを選択"}
      </button>
    </div>;
  }
  return { picking: !!picker, field };
}

export function Registration({ busy, initial, dismiss, actions, onDirty, shareAll }: {
  shareAll?: boolean;
  onDirty?: (value: boolean) => void;
  busy: boolean; actions: ProjectActions;
  initial: Draft; dismiss: (draft: Draft) => void;
}) {
  const [draft, setDraft] = useState(initial);
  useLayoutEffect(() => { onDirty?.(Object.values(draft).some(Boolean)); }, [draft, onDirty]);
  const [message, setMessage] = useState("");
  const [working, setWorking] = useState(false);
  const { picking, field } = useFolder(actions.pick, setMessage);
  const close = () => { if (!working) dismiss(draft); };
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working || picking) return;
    const name = draft.name.trim();
    const target = draft.target.trim();
    setMessage("");
    setWorking(true);
    try {
      await actions.add({ path: draft.path.trim(), ...(draft.localOnly && { localOnly: true }), ...(name && { name }), ...(target && { target }) });
      dismiss(emptyRegistration);
    } catch (error) { setMessage((error as Error).message); }
    finally { setWorking(false); }
  }
  return <Modal close={close} label="プロジェクトを登録">
    <header><h2><FolderGit2 />プロジェクトを登録</h2><button className="icon" disabled={working} aria-label="登録を閉じる" onClick={close}><X /></button></header>
    <form onSubmit={submit} autoComplete="off">
      <p>リポジトリのルートを指定すると、すべてのワークツリーを自動で検出します。</p>
      {field("信頼するローカルリポジトリの絶対パス", draft.path, path => setDraft(prev => ({ ...prev, path })), working)}
      <label>表示名（任意）<input name="name" value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}
        maxLength={100} placeholder="フォルダ名を使用" /></label>
      <label>既定の比較先（任意・ローカルブランチ）
        <input name="target" value={draft.target} onChange={e => setDraft({ ...draft, target: e.target.value })} placeholder="例　main、develop" />
      </label>
      <p>比較先を空欄にすると取り込みの判定を保留します。登録後に「プロジェクト設定」で候補から選べます。</p>
      {shareAll ? <p>共有時は Git 履歴と報告の詳細も送信します。</p> :
        <label><input type="checkbox" checked={draft.localOnly}
        onChange={e => setDraft({ ...draft, localOnly: e.target.checked })} /> この PC のみ（自動共有から除外）</label>}
      <small>閉じても、画面を再読み込みするまで入力内容を保持します。</small>
      {message && <p className="warning" role="alert">{message}</p>}
      <footer>
        <button className="link" type="button" disabled={working || picking || !(draft.path || draft.name || draft.target || draft.localOnly)}
          onClick={() => { setDraft(emptyRegistration); setMessage(""); }}>入力をクリア</button>
        <button className="primary" disabled={busy || working || picking}><Plus />{working ? "登録中…" : "登録して走査"}</button>
      </footer>
    </form>
  </Modal>;
}

export function ProjectSettings(options: {
  shareAll?: boolean;
  current: string; register: () => void; projects: Project[]; busy: boolean; close: () => void;
  save: ProjectActions["edit"]; pick: ProjectActions["pick"]; tabs: Record<string, ReactNode>; initialTab?: string;
}) {
  const { projects, busy, close, save, current, register } = options;
  const active = projects.filter(p => p.monitoring);
  const [tab, setTab] = useState(options.initialTab ?? "登録済み");
  const [editing, setEditing] = useState(current || active[0]?.id || "");
  const [stopping, setStopping] = useState(false);
  const [message, setMessage] = useState("");
  const [working, setWorking] = useState(false);
  const [path, setPath] = useState<string>();
  const { picking, field: folder } = useFolder(options.pick, setMessage);
  const project = active.find(p => p.id === editing);
  function switchTo(id: string) {
    setEditing(id);
    setPath(undefined);
    setStopping(false);
    setMessage("");
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project || working || picking) return;
    const form = new FormData(event.currentTarget);
    const field = (key: string) => form.get(key)?.toString().trim();
    const name = field("name");
    const target = field("target");
    setMessage("");
    setWorking(true);
    try {
      await save(project, stopping ? { monitoring: false } : {
        ...(path !== undefined && path.trim() !== project.path && { path: path.trim() }),
        name: name!, target: target || null, localOnly: options.shareAll ? !!project.localOnly : form.has("localOnly"),
      });
      close();
    } catch (error) { setMessage((error as Error).message); }
    finally { setWorking(false); }
  }
  return <Modal close={close} label="プロジェクト設定" className="settings project-settings">
    <header><h2><Settings2 />プロジェクト設定</h2><button className="icon" aria-label="設定を閉じる" onClick={close}><X /></button></header>
    <div className="setting-tabs" role="group" aria-label="設定の種類">
      {["登録済み", ...Object.keys(options.tabs)].map(name => <button key={name} aria-pressed={tab === name}
        disabled={working || picking} onClick={() => { setTab(name); setStopping(false); }}>{name}</button>)}
    </div>
    {tab !== "登録済み" && <div key={tab} className="setting-panel">{options.tabs[tab]}</div>}
    <div className="editing setting-panel" hidden={tab !== "登録済み"}>
      {!active.length ? <div className="no-projects">
        <p>登録中のプロジェクトはありません。</p>
        <button className="secondary" onClick={register}><Plus />プロジェクトを追加</button>
      </div> : <>
      <label>操作するプロジェクト
        <select disabled={working || picking} value={editing} onChange={event => switchTo(event.target.value)}>
          {!project && <option value={editing}>プロジェクトを選択</option>}
          {active.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      {project && <form key={editing} onSubmit={submit}>
        {stopping ? <>
          <code className="project-path">{project.path}</code>
          <p>このプロジェクトの監視を停止し、比較先や旧ID対応表を含む登録設定を削除します。保存済みの記録は履歴に残り、Git と作業ファイルはそのままです。</p>
        </> : <>
          {folder("プロジェクトのフォルダ（絶対パス）", path ?? project.path, setPath, working)}
          <p>移動後のリポジトリのルートを指定してください。監視先だけを変更し、ファイルは移動しません。</p>
          <label>表示名<input name="name" required defaultValue={project.name} maxLength={100} /></label>
          {!options.shareAll && <label><input type="checkbox" name="localOnly" defaultChecked={project.localOnly} /> この PC のみ（共有から除外）</label>}
          <Target project={project} value={project.target} label="既定の比較先（ローカルブランチ）" />
          <p>比較先を空欄にすると、このプロジェクトの既定の比較先を解除します。</p>
        </>}
        {message && <p className="warning" role="alert">{message}</p>}
        <footer>
          <button className="link" disabled={working || picking} type="button" onClick={() => setStopping(!stopping)}>
            {stopping ? "戻る" : "登録を解除…"}</button>
          <button className={stopping ? "danger" : "primary"} disabled={busy || working || picking || (!stopping && path?.trim() === "")}>
            {working ? "更新中…" : stopping ? "登録を解除する" : "保存して再取得"}
          </button>
        </footer>
      </form>}
      </>}
    </div>
  </Modal>;
}
