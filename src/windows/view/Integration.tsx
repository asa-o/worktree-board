import { useEffect, useState } from "react";
import { ArrowRightLeft, CheckCircle2, CircleAlert, CirclePlus, FilePenLine, Plug, RefreshCw } from "lucide-react";
import type { Source } from "../../contracts.ts";
import { products } from "../../ui/view.ts";
import type { Connection, ConnectionResult, Preview } from "../integration.ts";
import { command } from "./monitor.ts";

const states = {
  ready: ["設定済み", CheckCircle2], add: ["未設定", CirclePlus],
  relocate: ["更新可能", RefreshCw],
  switch: ["旧版", ArrowRightLeft], review: ["要確認", CircleAlert],
} as const;

const remedies = {
  locked: "別のアプリが使用中です。設定を開いているエディターや対象の製品を閉じ、「再確認」を押してください。",
  denied: "ファイルの書き換えが拒否されました。書き込み権限と、設定を開いているアプリを確認してください。",
  changed: "保存中に内容が変わりました。「再確認」を押し、最新の設定を確認してください。",
  space: "保存先の空き容量を確認してください。",
  failed: "設定ファイルと控えの保存先を確認してください。",
};

export function Integration({ generation }: { generation: string }) {
  const [scope, setScope] = useState<Source | "all">("all");
  const [connection, setConnection] = useState<Connection>();
  const [refresh, update] = useState(0);
  const [result, setResult] = useState<ConnectionResult>();
  const [problem, setProblem] = useState("");
  const [editing, setEditing] = useState("");
  const [product, choose] = useState<Source>("codex");
  const [kind, select] = useState<"hooks" | "mcp" | "userMcp">("hooks");
  const [plan, show] = useState<Preview>();
  const [backup, setBackup] = useState("");
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState("");
  const [message, notify] = useState("");
  useEffect(() => {
    let active = true;
    command<Connection>("preview_integration", { generation, connect: scope })
      .then(v => { if (active) setConnection(v); })
      .catch(e => { if (active) setProblem((e as Error).message); });
    return () => { active = false; };
  }, [generation, scope, refresh]);
  const rows = connection?.entries ?? [];
  const switching = rows.some(row => row.state === "switch");
  const review = rows.some(row => row.state === "review");
  const relocating = rows.some(row => row.state === "relocate");
  const startup = connection?.startup;
  const outcome = result ?? (startup !== "review" ? startup : undefined);
  async function automatic(enabled: boolean) {
    setBusy(true);
    setProblem("");
    try {
      await command("auto_relocate", { generation, enabled });
      setConnection(current => current && { ...current, automatic: enabled });
    } catch (e) { setProblem((e as Error).message); }
    finally { setBusy(false); }
  }
  async function edit(row: Connection["entries"][number]) {
    setBusy(true);
    setProblem("");
    reset();
    try {
      await command("open_integration", { generation, product: row.product, kind: row.kind });
      setEditing(row.file);
    } catch (e) { setProblem((e as Error).message); }
    finally { setBusy(false); }
  }
  function reload() {
    setEditing("");
    setConnection(undefined);
    update(n => n + 1);
  }
  async function connect() {
    if (!connection?.token) return;
    reset();
    setBusy(true);
    setProblem("");
    setResult(undefined);
    try {
      setResult(await command<ConnectionResult>("apply_integration", { generation, token: connection.token }));
    } catch (e) { setProblem((e as Error).message); }
    finally { setBusy(false); reload(); }
  }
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
    setResult(undefined);
    setProblem("");
    reset();
    try {
      const saved = await command<string>("apply_integration", { generation, token: plan.token });
      notify(plan.file + " を変更しました。同じフォルダに変更前の控えを保存しました。 " + saved);
    } catch (e) { fail((e as Error).message); }
    finally { setBusy(false); reload(); }
  }
  return <section className="agent-settings">
    <div className="connect-heading">
      <h3>この PC の連携</h3>
      <select aria-label="接続する製品" value={scope} disabled={busy} onChange={e => {
        setScope(e.target.value as typeof scope); setEditing("");
        setProblem(""); setResult(undefined); setConnection(undefined);
      }}>
        <option value="all">両方の製品</option><option value="codex">Codex のみ</option><option value="claude">Claude Code のみ</option>
      </select>
    </div>
    <p>フックで稼働を受け取り、MCP で進捗を記録します。{scope !== "codex" && "Claude はデスクトップの「Code」と CLI で同じ設定を使えます。"}</p>
    {connection ? <div className="agent-links">{rows.map(row => {
      const [state, Icon] = states[row.state];
      const name = row.kind === "hooks" ? "フック" : row.kind === "mcp" && row.product === "claude" ? "MCP（専用ファイル）" : "MCP";
      return <details key={row.file}>
        <summary><b>{row.product === "claude" ? "Claude Code" : "Codex"}</b> {name}
          <span className={row.state}><Icon />{state}</span></summary>
        <code>{row.file}</code>
        {row.editable && <div className="editor-action">
          <button className="secondary" disabled={busy} onClick={() => void edit(row)}>
            <FilePenLine />メモ帳で開く
          </button>
          {editing === row.file && <p role="status">編集を保存したら「再確認」を押してください。</p>}
        </div>}
      </details>;
    })}</div> : !problem && <p role="status">設定を確認中…</p>}
    {rows.some(r => r.disabled) && <p className="warning">フックの無効化設定は維持します。製品側で有効にしてください。</p>}
    {review ? <p className="warning">要確認の設定があります。項目を開き、メモ帳で修正してから「再確認」を押してください。もう一方の製品だけを選ぶこともできます。</p> :
      connection?.token && <p>対象の製品を閉じてから実行してください。変更前の控えを各ファイルの隣に保存します。
        {relocating && "以前のインストール先を現在の場所に更新します。"}
        {switching && "旧版の連携先を Windows 版に変更します。旧版の記録は残ります。"}</p>}
    <div className="connect-actions">
      {connection?.token && <button className="primary" disabled={busy || !!editing} onClick={connect}><Plug />
        {relocating ? (scope === "all" ? "すべての連携先を更新" : "連携先を更新") :
          switching ? (scope === "all" ? "すべて Windows 版に切り替える" : "Windows 版に切り替える") :
          scope === "all" ? "すべて接続する" : "接続する"}</button>}
      <button className="secondary" disabled={busy} onClick={() => { reset(); setProblem(""); setResult(undefined); reload(); }}><RefreshCw />再確認</button>
    </div>
    {problem && <p role="alert" className="warning">{problem}</p>}
    {outcome && <div className="connect-result">
      {outcome.state === "saved" ? <p role="status">{result ? "連携設定を保存しました。" : "起動時に連携先を更新しました。"}</p> : <div role="alert">
        <p className="warning"><b>{outcome.issue?.file ?? "連携設定"} を保存できませんでした。</b>
          {remedies[outcome.issue?.reason ?? "failed"]}</p>
        <p className="warning">{outcome.state === "restored" ? "変更した設定は元に戻しました。" :
          "一部を元に戻せませんでした。控えと次のファイルを確認してください。 " + outcome.failed.join("、")}</p>
      </div>}
      {!!outcome.backups.length && <details><summary>変更前の控え（{outcome.backups.length}件）</summary>
        {outcome.backups.map(name => <code key={name}>{name}</code>)}</details>}
    </div>}
    {startup === "review" && !result && <p className="warning">起動時に自動更新を見送りました。両製品の設定を確認してください。</p>}
    <div className="auto-relocate">
      <label><input type="checkbox" checked={connection?.automatic ?? false} disabled={busy || !connection}
        onChange={e => void automatic(e.target.checked)} />起動時にインストール先の変更を反映する</label>
      <p>両製品の登録済みの連携先だけを更新し、変更前の控えを残します。Codex でフックの再承認が必要になることがあります。</p>
    </div>
    <p>設定後は製品を開き直し、フックの信頼状態を確認してください。新しい会話を始めると「連携診断」で最終通知と最終報告を確認できます。</p>
    <h3 className="individual">個別に追加・解除</h3>
    <div className="commands">
      <label>製品<select value={product} disabled={busy} onChange={e => { choose(e.target.value as Source); select("hooks"); reset(); }}>
        <option value="codex">Codex</option><option value="claude">Claude Code</option>
      </select></label>
      <label>連携の種類<select value={kind} disabled={busy} onChange={e => { select(e.target.value as typeof kind); reset(); }}>
        <option value="hooks">フック</option>
        {product === "claude" && <option value="userMcp">MCP（ユーザー設定）</option>}
        <option value="mcp">{product === "claude" ? "MCP（専用ファイル）" : "MCP"}</option>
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
  </section>;
}
