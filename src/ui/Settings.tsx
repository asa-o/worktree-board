import { useEffect, useState, type FormEvent } from "react";
import { ProjectSettings, type ProjectActions } from "./Projects.tsx";
export { Modal } from "./Projects.tsx";
import type { Erasure, Project, Retention } from "../board/model.ts";
import { api, type Save } from "./api.ts";
import { Sharing } from "./Sharing.tsx";

interface Options {
  inactivityDays: number;
  projects: Project[]; busy: boolean; close: () => void; save: Save; retention: Retention; erased: () => void;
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

export function projectActions(save: Save): ProjectActions {
  return {
    pick: signal => api("folder", {}, "POST", signal),
    add: input => save("repositories", input),
    edit: (project, patch) => save("repositories/" + project.id, patch, "PATCH"),
    override: (row, target) => save("repositories/" + row.projectId, { worktreeId: row.id, target }, "PATCH"),
    recheck: row => api("worktrees/" + row.id + "/recheck", {}),
  };
}

export function Settings(options: Options & { current: string; register: () => void; sharing?: boolean }) {
  return <ProjectSettings {...options} save={projectActions(options.save).edit} initialTab={options.sharing ? "共有" : "登録済み"}
    tabs={{ 保存データ: <Storage {...options} />, 共有: <Sharing projects={options.projects.filter(p => p.monitoring)} /> }} />;
}
