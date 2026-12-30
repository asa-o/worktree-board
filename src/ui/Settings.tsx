import { useEffect, useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { FolderGit2, FolderOpen, Plus, Settings2, X } from "lucide-react";
import type { Erasure, Project, Retention } from "../board/model.ts";
import { api, type Save } from "./api.ts";
import { Sharing } from "./Sharing.tsx";

export function Modal({ label, children, close, drawer = false, className = "settings" }: {
  label: string; children: ReactNode; close: () => void; drawer?: boolean; className?: string;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog className={drawer ? "drawer" : className} ref={ref} aria-label={label}
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const r = event.currentTarget.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close();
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

export function Override({ project, id, save, busy }: { project: Project; id: string; save: Save; busy: boolean }) {
  const [message, setMessage] = useState("");
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const target = new FormData(event.currentTarget).get("target")?.toString().trim() || null;
    setMessage("保存中…");
    try {
      await save("repositories/" + project.id, { worktreeId: id, target }, "PATCH");
      setMessage("保存しました。");
    } catch (error) { setMessage((error as Error).message); }
  }
  return <details className="override">
    <summary>比較先を変更</summary>
    <form onSubmit={submit}>
      <Target project={project} value={project.overrides[id]} label="この作業場所の比較先" />
      <p>空欄でブランチの親設定またはプロジェクトの既定値に戻ります。</p>
      <button disabled={busy} className="secondary">保存して再取得</button>
      <p role="status">{message}</p>
    </form>
  </details>;
}

interface Options {
  inactivityDays: number;
  projects: Project[]; busy: boolean; close: () => void; save: Save; retention: Retention; erased: () => void;
}

export const emptyRegistration = { path: "", name: "", target: "", localOnly: false };
type Draft = typeof emptyRegistration;

export function Registration({ busy, initial, dismiss, save }: Pick<Options, "busy" | "save"> & {
  initial: Draft; dismiss: (draft: Draft, share?: boolean) => void;
}) {
  const [draft, setDraft] = useState(initial);
  const [message, setMessage] = useState("");
  const [working, setWorking] = useState(false);
  const [picker, setPicker] = useState<AbortController>();
  const pathId = useId();
  useEffect(() => () => picker?.abort(), [picker]);
  const close = () => { if (!working) dismiss(draft); };
  async function browse() {
    const controller = new AbortController();
    setPicker(controller);
    setMessage("");
    try {
      const { path } = await api<{ path: string | null }>("folder", {}, "POST", controller.signal);
      if (path) setDraft(previous => ({ ...previous, path }));
    } catch (error) {
      if (!controller.signal.aborted) setMessage((error as Error).message);
    } finally { setPicker(undefined); }
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (working || picker) return;
    const name = draft.name.trim();
    const target = draft.target.trim();
    setMessage("");
    setWorking(true);
    try {
      await save("repositories", { path: draft.path.trim(), ...(draft.localOnly && { localOnly: true }), ...(name && { name }), ...(target && { target }) });
      dismiss(emptyRegistration, !draft.localOnly);
    } catch (error) { setMessage((error as Error).message); }
    finally { setWorking(false); }
  }
  return <Modal close={close} label="プロジェクトを登録">
    <header><h2><FolderGit2 />プロジェクトを登録</h2><button className="icon" disabled={working} aria-label="登録を閉じる" onClick={close}><X /></button></header>
    <form onSubmit={submit} autoComplete="off">
      <p>リポジトリのルートを指定すると、すべてのワークツリーを自動で検出します。</p>
      <div className="folder-field">
        <label htmlFor={pathId}>信頼するローカルリポジトリの絶対パス</label>
        <input id={pathId} required name="path" value={draft.path} readOnly={!!picker || working}
          onChange={e => setDraft({ ...draft, path: e.target.value })} placeholder="D:\サンプル\日記" />
        <button className="secondary" type="button" disabled={!!picker || working} onClick={browse}>
          <FolderOpen />{picker ? "選択中…" : "フォルダを選択"}
        </button>
      </div>
      <label>表示名（任意）<input name="name" value={draft.name} onChange={e => setDraft({ ...draft, name: e.target.value })}
        maxLength={100} placeholder="フォルダ名を使用" /></label>
      <label>既定の比較先（任意・ローカルブランチ）
        <input name="target" value={draft.target} onChange={e => setDraft({ ...draft, target: e.target.value })} placeholder="例　main、develop" />
      </label>
      <p>比較先を空欄にすると取り込みの判定を保留します。登録後に「プロジェクト設定」で候補から選べます。</p>
      <label><input type="checkbox" checked={draft.localOnly}
        onChange={e => setDraft({ ...draft, localOnly: e.target.checked })} /> この PC のみ（自動共有から除外）</label>
      <small>閉じても、このページを再読み込みするまで入力内容を保持します。</small>
      {message && <p className="warning" role="alert">{message}</p>}
      <footer>
        <button className="link" type="button" disabled={working || !!picker || !(draft.path || draft.name || draft.target || draft.localOnly)}
          onClick={() => { setDraft(emptyRegistration); setMessage(""); }}>入力をクリア</button>
        <button className="primary" disabled={busy || working || !!picker}><Plus />{working ? "登録中…" : "登録して走査"}</button>
      </footer>
    </form>
  </Modal>;
}

function Storage({ projects, retention, inactivityDays, save, busy, erased }: Options) {
  const [id, select] = useState("");
  const [preview, show] = useState<Erasure>();
  const [working, work] = useState(false);
  const [message, setMessage] = useState("");
  const stopped = projects.filter(p => !p.monitoring);
  const project = stopped.find(p => p.id === id);
  const path = "repositories/" + id + "/erasure";
  useEffect(() => {
    const controller = new AbortController();
    const { signal } = controller;
    if (id && !busy) api<Erasure>(path, undefined, "GET", signal)
      .then(value => { if (!signal.aborted) show(value); })
      .catch(e => { if (!signal.aborted) setMessage(e.message); });
    return () => controller.abort();
  }, [id, path, busy]);
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const data = new FormData(event.currentTarget);
    work(true);
    try {
      await save("retention", { events: Number(data.get("events")), diagnostics: Number(data.get("diagnostics")) });
      setMessage("保持期間を保存しました。");
    } catch (error) { setMessage((error as Error).message); }
    finally { work(false); }
  }
  async function saveThreshold(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const days = Number(new FormData(event.currentTarget).get("inactivityDays"));
    work(true);
    try {
      await save("inactivity", { days });
      setMessage("長期停滞の判定日数を保存しました。");
    } catch (error) { setMessage((error as Error).message); }
    finally { work(false); }
  }
  async function erase() {
    if (!preview || !project) return;
    work(true);
    try {
      await save(path, { confirmation: preview.confirmation });
      erased();
      setMessage("保存データを削除しました。");
    } catch (error) { setMessage((error as Error).message); }
    finally { select(""); show(undefined); work(false); }
  }
  return <>
    <form className="inactivity" onSubmit={saveThreshold}>
      <label>長期停滞の判定（日）
        <input name="inactivityDays" type="number" min="1" max="3650" required defaultValue={inactivityDays} />
      </label>
      <button className="secondary" disabled={busy || working}>判定日数を保存</button>
      <p>指定した日数を過ぎても活動がない未完了の作業を「要確認」に表示します。</p>
    </form>
    <form onSubmit={submit}>
      <h3>自動で整理する記録</h3>
      <div className="days">
        <label>稼働の履歴（日）<input name="events" type="number" min="1" max="3650" required defaultValue={retention.events} /></label>
        <label>診断エラー（日）<input name="diagnostics" type="number" min="1" max="3650" required defaultValue={retention.diagnostics} /></label>
      </div>
      <p>保存後に期限を過ぎた記録を削除します。各セッションの最終状態、進捗報告、Git の観測と未処理の報告は残ります。</p>
      <button className="secondary" disabled={busy || working}>保持期間を保存</button>
    </form>
    <section className="erasure">
      <h3>監視を停止したプロジェクトの記録を削除</h3>
      {stopped.length ? <label>削除対象
        <select value={id} disabled={working} onChange={e => { show(undefined); setMessage(""); select(e.target.value); }}>
          <option value="">プロジェクトを選択</option>
          {stopped.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label> : <p>対象はありません。「登録済み」で監視を停止すると、ここで記録を削除できます。</p>}
      {project && preview && <>
        <code>{project.path}</code>
        <p>作業場所 {preview.worktrees}件 ・ Git 観測 {preview.observations}件 ・ 稼働通知 {preview.events}件<br />
          作業 {preview.tasks}件 ・ 報告 {preview.reports}件 ・ メモ {preview.memos}件 ・ 未処理 {preview.pending}件 ・ 受信キャッシュ {preview.cursors}件</p>
        <p className="warning">「{project.name}」の記録は元に戻せません。実際の Git、作業ファイル、別に作った控えは残ります。</p>
        <footer>
          <button type="button" className="link" disabled={working} onClick={() => { select(""); show(undefined); }}>キャンセル</button>
          <button type="button" className="danger" disabled={busy || working} onClick={erase}>この記録を削除する</button>
        </footer>
      </>}
    </section>
    <p role="status">{message}</p>
  </>;
}

export function Settings(options: Options & { current: string; register: () => void; sharing?: boolean }) {
  const { projects, busy, close, save, current, register } = options;
  const active = projects.filter(p => p.monitoring);
  const [tab, setTab] = useState(options.sharing ? "共有" : "登録済み");
  const [editing, setEditing] = useState(current || active[0]?.id || "");
  const [stopping, setStopping] = useState(false);
  const [message, setMessage] = useState("");
  const [working, setWorking] = useState(false);
  const project = active.find(p => p.id === editing);
  function switchTo(id: string) {
    setEditing(id);
    setStopping(false);
    setMessage("");
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!project) return;
    const form = new FormData(event.currentTarget);
    const field = (key: string) => form.get(key)?.toString().trim();
    const name = field("name");
    const target = field("target");
    setMessage("");
    setWorking(true);
    try {
      await save("repositories/" + project.id, stopping ? { monitoring: false } : { name, target: target || null, localOnly: form.has("localOnly") }, "PATCH");
      close();
    } catch (error) { setMessage((error as Error).message); }
    finally { setWorking(false); }
  }
  return <Modal close={close} label="プロジェクト設定">
    <header><h2><Settings2 />プロジェクト設定</h2><button className="icon" aria-label="設定を閉じる" onClick={close}><X /></button></header>
    <div className="setting-tabs" role="group" aria-label="設定の種類">
      {["登録済み", "保存データ", "共有"].map(name => <button key={name} aria-pressed={tab === name}
        disabled={working} onClick={() => { setTab(name); setStopping(false); }}>{name}</button>)}
    </div>
    {tab === "保存データ" && <Storage {...options} />}
    {tab === "共有" && <Sharing projects={active} />}
    <div className="editing" hidden={tab !== "登録済み"}>
      {!active.length ? <div className="no-projects">
        <p>登録中のプロジェクトはありません。</p>
        <button className="secondary" onClick={register}><Plus />プロジェクトを追加</button>
      </div> : <>
      <label>操作するプロジェクト
        <select disabled={working} value={editing} onChange={event => switchTo(event.target.value)}>
          {!project && <option value={editing}>プロジェクトを選択</option>}
          {active.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
        </select>
      </label>
      {project && <form key={editing} onSubmit={submit}>
        <code className="project-path">{project.path}</code>
        {stopping ? <p>このプロジェクトの監視を停止し、比較先や旧ID対応表を含む登録設定を削除します。保存済みの記録は履歴に残り、Git と作業ファイルはそのままです。</p> : <>
          <label>表示名<input name="name" required defaultValue={project.name} maxLength={100} /></label>
          <label><input type="checkbox" name="localOnly" defaultChecked={project.localOnly} /> この PC のみ（共有から除外）</label>
          <Target project={project} value={project.target} label="既定の比較先（ローカルブランチ）" />
          <p>比較先を空欄にすると、このプロジェクトの既定の比較先を解除します。</p>
        </>}
        {message && <p className="warning" role="alert">{message}</p>}
        <footer>
          <button className="link" disabled={working} type="button" onClick={() => setStopping(!stopping)}>
            {stopping ? "戻る" : "登録を解除…"}</button>
          <button className={stopping ? "danger" : "primary"} disabled={busy || working}>
            {working ? "更新中…" : stopping ? "登録を解除する" : "保存して再取得"}
          </button>
        </footer>
      </form>}
      </>}
    </div>
  </Modal>;
}
