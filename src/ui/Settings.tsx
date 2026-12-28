import { useId, useLayoutEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Plus, Settings2, X } from "lucide-react";
import type { Project } from "../board/model.ts";
import type { Save } from "./api.ts";

export function Modal({ label, children, close, drawer = false }: {
  label: string; children: ReactNode; close: () => void; drawer?: boolean;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return <dialog className={drawer ? "drawer" : "settings"} ref={ref} aria-label={label}
    onCancel={event => { event.preventDefault(); close(); }}
    onClick={event => {
      if (event.target !== event.currentTarget) return;
      const r = event.currentTarget.getBoundingClientRect();
      if (event.clientX < r.left || event.clientX > r.right || event.clientY < r.top || event.clientY > r.bottom) close();
    }}>{children}</dialog>;
}

function Target({ project, value, label }: { project?: Project | undefined; value?: string | null | undefined; label: string }) {
  const list = useId();
  return <label>{label}
    <input name="target" list={list} placeholder="未設定" defaultValue={value ?? ""} autoComplete="off" />
    <datalist id={list}>{project?.candidates.map(name => <option key={name} value={name} />)}</datalist>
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

export function Settings({ projects, busy, close, save }: { projects: Project[]; busy: boolean; close: () => void; save: Save }) {
  const [editing, setEditing] = useState("");
  const [stopping, setStopping] = useState(false);
  const [message, setMessage] = useState("");
  const [working, setWorking] = useState(false);
  const active = projects.filter(p => p.monitoring);
  const project = active.find(p => p.id === editing);
  function switchTo(id: string) {
    setEditing(id);
    setStopping(false);
    setMessage("");
  }
  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const form = new FormData(event.currentTarget);
    const field = (key: string) => form.get(key)?.toString().trim();
    const name = field("name");
    const target = field("target");
    setMessage("");
    setWorking(true);
    try {
      if (project) {
        await save("repositories/" + project.id, stopping ? { monitoring: false } : { name, target: target || null }, "PATCH");
      } else {
        await save("repositories", { path: field("path"), ...(name && { name }), ...(target && { target }) });
      }
      close();
    } catch (error) { setMessage((error as Error).message); }
    finally { setWorking(false); }
  }
  return <Modal close={close} label="プロジェクト設定">
    <header><h2><Settings2 />プロジェクト設定</h2><button className="icon" aria-label="設定を閉じる" onClick={close}><X /></button></header>
    <label>操作するプロジェクト
      <select disabled={working} value={editing} onChange={event => switchTo(event.target.value)}>
        <option value="">新しく登録</option>
        {active.map(p => <option key={p.id} value={p.id}>{p.name}</option>)}
      </select>
    </label>
    <form key={editing} onSubmit={submit}>
      {project ? <code>{project.path}</code> : <label>信頼するローカルリポジトリの絶対パス
        <input required name="path" autoComplete="off" placeholder="D:\サンプル\日記" /></label>}
      {stopping ? <p>このプロジェクトの監視を停止し、比較先や旧ID対応表を含む登録設定を削除します。保存済みの記録は履歴に残り、Git と作業ファイルはそのままです。</p> : <>
        <label>表示名<input name="name" required={!!project} defaultValue={project?.name} maxLength={100} placeholder="フォルダ名を使用" /></label>
        <Target project={project} value={project?.target} label="既定の比較先（ローカルブランチ）" />
        <p>空欄のまま登録すると判定を保留します。登録後は候補から選べます。変更はボードの設定に保存されます。</p>
      </>}
      {message && <p className="warning" role="alert">{message}</p>}
      <footer>
        {project && <button className="link" disabled={working} type="button" onClick={() => setStopping(!stopping)}>
          {stopping ? "戻る" : "登録を解除…"}</button>}
        <button className="primary" disabled={busy || working}>
          {!project && <Plus />}{working ? "更新中…" : stopping ? "登録を解除する" : project ? "保存して再取得" : "登録して走査"}
        </button>
      </footer>
    </form>
  </Modal>;
}
