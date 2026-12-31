import { useState } from "react";
import type { Source } from "../../contracts.ts";
import { products } from "../../ui/view.ts";
import type { Preview } from "../integration.ts";
import { command } from "./monitor.ts";

export function Integration({ generation }: { generation: string }) {
  const [product, choose] = useState<Source>("codex");
  const [kind, select] = useState<"hooks" | "mcp">("hooks");
  const [plan, show] = useState<Preview>();
  const [backup, setBackup] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [message, notify] = useState("");
  function reset() {
    show(undefined);
    fail("");
    notify("");
    setBackup("");
  }
  async function preview(backup?: string) {
    reset();
    setBusy(true);
    try {
      show(await command<Preview>("preview_integration", { generation, product, kind, ...(backup && { backup }) }));
      setBackup(backup ?? "");
    } catch (e) { fail((e as Error).message); }
    finally { setBusy(false); }
  }
  async function apply() {
    if (!plan?.token) return;
    setBusy(true);
    reset();
    try {
      const saved = await command<string>("apply_integration", { generation, token: plan.token });
      notify(plan.file + " を変更しました。同じフォルダに変更前の控えを保存しました。 " + saved);
    } catch (e) { fail((e as Error).message); }
    finally { setBusy(false); }
  }
  return <section className="agent-settings">
    <p>フックで稼働を受け取り、MCP で進捗を記録します。製品ごとに両方の設定を確認してください。</p>
    <div className="commands">
      <label>製品<select value={product} disabled={busy} onChange={e => { choose(e.target.value as Source); reset(); }}>
        <option value="codex">Codex</option><option value="claude">Claude Code</option>
      </select></label>
      <label>連携の種類<select value={kind} disabled={busy} onChange={e => { select(e.target.value as typeof kind); reset(); }}>
        <option value="hooks">フック</option><option value="mcp">MCP</option>
      </select></label>
      <button className="secondary" disabled={busy} onClick={() => void preview()}>設定を確認</button>
    </div>
    {product === "claude" && kind === "mcp" && <p>専用ファイルを使います。適用後は claude の起動時に
      <code> --mcp-config </code>で設定ファイルを指定してください。</p>}
    {plan && <>
      <code className="project-path">{plan.file}</code>
      {plan.backups.length > 0 && <label>操作を選択
        <select value={backup} disabled={busy} onChange={e => void preview(e.target.value)}>
          <option value="">追加の差分</option>
          {plan.backups.map(name => <option key={name} value={name}>解除 ・ {name}</option>)}
        </select>
      </label>}
      {backup && <code>{backup}</code>}
      {plan.disabled && <p className="warning">全フックが無効です。有効化は製品側で行ってください。</p>}
      {plan.review.length > 0 ? <p className="warning">既存の登録を確認してください。変更は行いません。 {plan.review.join("、")}</p> :
        !plan.changed.length ? <p>変更する項目はありません。</p> :
        <p><b>{plan.remove ? "解除" : "追加"}する項目</b>　{plan.changed.join("、")}</p>}
      <details><summary>{products[product]} で使う定義を表示</summary>
        <pre>{JSON.stringify(plan.definition, null, 2)}</pre>
        {product === "codex" && kind === "hooks" && <p>PreToolUse は request_user_input だけが対象です。</p>}
      </details>
      {plan.token && <>
        <p>設定の隣に控えを保存します。解除には追加時の控えを選びます。確認は5分間有効です。</p>
        <button className="primary" disabled={busy} onClick={apply}>
          {plan.remove ? "確認した項目を解除" : "確認した項目を追加"}
        </button>
      </>}
    </>}
    {message && <p role="status">{message}</p>}
    {error && <p role="alert" className="warning">{error}</p>}
    <p className="muted">反映後は製品側で有効化・信頼状態を確認し、新しい会話で「連携診断」を確認してください。</p>
  </section>;
}
