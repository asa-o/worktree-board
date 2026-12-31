import { useEffect, useState } from "react";
import type { Backup } from "../backups.ts";
import { stamp } from "../../ui/view.ts";
import { command } from "./monitor.ts";

export function Backups({ generation, revision }: { generation: string; revision: number }) {
  const [list, show] = useState<Backup[]>([]);
  const [backup, select] = useState("");
  const [message, report] = useState("");
  const [busy, lock] = useState(false);
  useEffect(() => {
    let active = true;
    command<Backup[]>("list_backups", { generation }).then(items => { if (active) show(items); })
      .catch(e => { if (active) report(e.message); });
    return () => { active = false; };
  }, [generation]);
  async function run(restore: boolean) {
    lock(true);
    report("");
    try {
      if (restore) {
        const copy = await command<{ dir: string }>("restore_backup", { generation, backup });
        report("別名で復旧しました。使用中のデータは変わりません。復旧先　" + copy.dir);
      } else {
        const copy = await command<{ dir: string; id: string }>("create_backup", { generation, revision });
        show(await command<Backup[]>("list_backups", { generation }));
        select(copy.id);
        report("控えを作成しました。保存先　" + copy.dir);
      }
    } catch (e) { report((e as Error).message); }
    finally { lock(false); }
  }
  return <section className="backup">
    <h3>バックアップと復旧</h3>
    <p>この PC に登録設定と確定済みの記録を保存します。メモや作業パスを含むため、控えは公開しないでください。作業ファイル、受信箱、製品の連携設定は含みません。</p>
    <button className="secondary" disabled={busy} onClick={() => void run(false)}>控えを作成</button>
    {list.length > 0 && <>
      <label>復旧する控え<select value={backup} disabled={busy} onChange={e => { select(e.target.value); report(""); }}>
        <option value="">作成日時を選択</option>
        {list.map(b => <option key={b.id} value={b.id}>{stamp(b.at)} ・ {b.id.slice(0, 8)}</option>)}
      </select></label>
      <p>整合性を検査し、新しいフォルダに復旧します。切り替える場合はアプリと連携を止めてから、復旧手順に従ってください。</p>
      <button className="secondary" disabled={busy || !backup} onClick={() => void run(true)}>別名で復旧</button>
    </>}
    <p role="status">{busy ? "照合中…" : message}</p>
  </section>;
}
