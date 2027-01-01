import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Monitor, Network, Pause, RefreshCw } from "lucide-react";
import { alias } from "../../cloud-contract/sync.ts";
import type { Endpoint } from "../connection.ts";
import type { Operation, Status, PeerStatus } from "../enrollment.ts";
import type { Places } from "../protocol.ts";
import { command } from "./monitor.ts";

type Execute = (op: Operation) => void;

function Choose({ board, peer, run, busy, editing }: {
  board: Places; peer: PeerStatus; run: Execute; busy: boolean; editing: (dirty: boolean) => void;
}) {
  const initial = peer.choices;
  const projects = board.projects.filter(p => p.monitoring && !p.localOnly);
  const [automatic, automate] = useState(!!initial.automatic);
  const [text, allowText] = useState(initial?.text ?? false);
  const [history, allowHistory] = useState(initial?.history ?? false);
  const [chosen, select] = useState<Record<string, string>>(() =>
    Object.fromEntries(initial?.projects.map(p => [p.project, p.name]) ?? []));
  const defaultName = (i: number) => alias.safeParse(projects[i]!.name).data ?? "プロジェクト " + (i + 1);
  const projectName = (i: number) => chosen[projects[i]!.id] ?? defaultName(i);
  const items = projects.flatMap((p, i) => automatic || Object.hasOwn(chosen, p.id)
    ? [{ project: p.id, name: projectName(i).trim() }] : []);
  const valid = items.every(p => alias.safeParse(p.name).success);
  // 監視対象の増減だけで未保存扱いにすると、別の PC の設定に移れなくなる。
  const dirty = !!initial.automatic !== automatic || initial.text !== (automatic || text) || initial.history !== (automatic || history) ||
    projects.some((p, i) => {
      const saved = initial.projects.find(v => v.project === p.id);
      const expected = saved?.name ?? (initial.automatic ? defaultName(i) : undefined);
      return expected !== items.find(item => item.project === p.id)?.name;
    });
  useLayoutEffect(() => { editing(dirty); return () => editing(false); }, [dirty, editing]);
  return <form onSubmit={e => {
    e.preventDefault();
    if (!busy && valid && items.length <= 16) run({ action: "save",
      pc: peer.pc, choices: { projects: items, text: automatic || text, history: automatic || history,
        ...(automatic && { automatic: true as const }) } });
  }}>
    <div>
      <h3>共有するプロジェクト<small>{items.length} / 16</small></h3>
      <label><input type="checkbox" checked={automatic} onChange={e => automate(e.target.checked)} />
        「{peer.name}」に全件を自動共有</label>
      <p>{automatic ? "接続中は保存後から、次回の起動時も送信します。今後追加するプロジェクト、報告の詳細、Git 履歴を含みます。" :
        "チェックした作業だけを送ります。"}「この PC のみ」と監視停止中のものは対象外です。</p>
      {!projects.length && <p>「プロジェクトを追加」から共有するリポジトリを登録できます。</p>}
      {projects.map((p, i) => {
        const selected = automatic || Object.hasOwn(chosen, p.id);
        return <div className="share-choice" key={p.id}>
          <label><input type="checkbox" checked={selected} disabled={automatic || !selected && items.length >= 16}
            onChange={() => {
              const next = { ...chosen };
              if (selected) delete next[p.id];
              else next[p.id] = defaultName(i);
              select(next);
            }} />{p.name}</label>
          {selected && <input value={projectName(i)} aria-label={p.name + " の共有名"}
            onChange={e => select({ ...chosen, [p.id]: e.target.value })} />}
        </div>;
      })}
    </div>
    {!!items.length && <div>
      <h3>共有する内容</h3>
      <p>標準で共有名、件名、ブランチ、比較先、稼働・進捗・検証、Git の状態、時系列、通知を送信します。</p>
      <label><input type="checkbox" checked={automatic || text} disabled={automatic} onChange={e => allowText(e.target.checked)} />報告の詳細（次の作業・確認結果・残り）</label>
      <label><input type="checkbox" checked={automatic || history} disabled={automatic} onChange={e => allowHistory(e.target.checked)} />Git 履歴（件名・作成者・参照・コミット ID）</label>
      <p>共有名や件名、履歴の内容に秘密を含めないでください。フォルダのパスや会話は送りません。</p>
    </div>}
    {!valid && <p>共有名は各40文字以内で、パス・URL・メールアドレスなどを含めずに入力してください。</p>}
    {items.length > 16 && <p className="warning">共有対象を16件以内にしてください。</p>}
    {dirty && <p role="status">変更を保存すると次の送信から反映します。</p>}
    <footer><button className="primary" disabled={busy || !valid || items.length > 16}>共有設定を保存</button></footer>
  </form>;
}

function Address({ data, peer, candidate, run, busy }: {
  data: Status; peer?: PeerStatus; candidate?: Status["candidate"]; run: Execute; busy: boolean;
}) {
  const [role, setRole] = useState<Endpoint["role"]>(peer?.endpoint.role ?? "dial");
  const [local, setLocal] = useState(peer?.endpoint.local ?? "");
  const [remote, setRemote] = useState(peer?.endpoint.remote ?? "");
  const [port, setPort] = useState(String(peer?.endpoint.port ?? 47821));
  const [checked, check] = useState(false);
  const valid = data.addresses.some(a => a.ip === local) && /^\d{1,3}(\.\d{1,3}){3}$/.test(remote) &&
    remote.split(".").every(n => String(Number(n)) === n && Number(n) <= 255) && remote !== local &&
    /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(remote) &&
    /^\d{4,5}$/.test(port) && Number(port) >= 1024 && Number(port) <= 65535;
  return <form onSubmit={e => {
    e.preventDefault();
    if (busy || !valid || !checked) return;
    const endpoint = { role, local, remote, port: Number(port) };
    if (peer) run({ action: "address", pc: peer.pc, endpoint });
    else if (candidate) run({ action: "approve", token: candidate.token, endpoint });
    check(false);
  }}>
    <p>片方を「接続を待つ」、もう片方を「相手につなぐ」にします。両方で同じポートを指定します。</p>
    <div className="direct-fields" onChange={() => check(false)}>
      <label>この PC の役割<select value={role} onChange={e => setRole(e.target.value as Endpoint["role"])}>
        <option value="dial">相手につなぐ</option><option value="listen">接続を待つ</option>
      </select></label>
      <label>使用する LAN・VPN<select value={local} onChange={e => setLocal(e.target.value)}>
        <option value="">ネットワークを選択</option>
        {data.addresses.map(a => <option key={a.ip} value={a.ip}>{a.name}　{a.ip}</option>)}
      </select></label>
      <label>相手の IPv4 アドレス<input value={remote} maxLength={15} placeholder="例　192.168.1.20"
        onChange={e => setRemote(e.target.value.trim())} /></label>
      <label>TCP ポート<input value={port} inputMode="numeric" maxLength={5} onChange={e => setPort(e.target.value)} /></label>
    </div>
    {role === "listen" && <p>Windows の受信許可はこのネットワーク・相手・ポートに限定してください。相手ごとに別の待受ポートを使います。</p>}
    <div className="direct-print"><b>{(peer ?? candidate)?.name} の証明書</b>
      <code>{(peer ?? candidate)?.fingerprint}</code></div>
    <label><input type="checkbox" checked={checked} onChange={e => check(e.target.checked)} />
      相手の画面と指紋が一致し、接続経路も確認しました</label>
    <footer><button className="primary" disabled={busy || !valid || !checked}>
      {peer ? "接続先を更新" : "この PC を承認"}</button></footer>
  </form>;
}

export function Sharing({ board }: { board: Places }) {
  const [data, set] = useState<Status>();
  const [name, rename] = useState<string>();
  const [current, select] = useState("");
  const [candidate, preview] = useState<Status["candidate"]>();
  const [dirty, editing] = useState(false);
  const [busy, wait] = useState(false);
  const [message, show] = useState("");
  const [remove, confirm] = useState("");
  const seq = useRef(0);
  const generation = board.generation;
  async function run(operation: Operation) {
    const id = ++seq.current;
    const poll = operation.action === "status";
    if (!poll) wait(true);
    try {
      const v = await command<Status>("manage_sharing", { generation, operation });
      if (seq.current !== id) return;
      set(v);
      if (!poll || v.message) show(v.message);
      if (operation.action === "inspect") preview(v.candidate);
      if (operation.action === "approve" && v.peers.length > (data?.peers.length ?? 0)) {
        select(v.peers.at(-1)!.pc);
        preview(undefined);
      }
      if (operation.action === "remove") confirm("");
    } catch { if (seq.current === id) show("設定を確認できません。入力と接続状況を確認してください。"); }
    finally { if (seq.current === id) wait(false); }
  }
  useEffect(() => {
    if (busy) return;
    const timer = setTimeout(() => void run({ action: "status" }), data ? 3000 : 0);
    return () => clearTimeout(timer);
  }, [data, busy, generation]);
  async function file(action: "export" | "inspect") {
    try {
      const folder = await invoke<string | null>("pick_folder");
      if (folder) await run({ action, folder });
    } catch { show("フォルダを開けません。"); }
  }
  if (!data) return <p>{message || "共有設定を確認中…"}
    {message && <button onClick={() => run({ action: "status" })}>再取得</button>}</p>;
  const display = name ?? data.name;
  const peer = data.peers.find(p => p.pc === current) ?? data.peers[0];
  const automatic = data.peers.some(p => p.choices.automatic);
  const manual = data.peers.some(p => !p.choices.automatic && p.choices.projects.length);
  return <section className="pc-sharing">
    <div className="share-state">
      <h3><Network />直接接続　{data.active ? "オン" : "オフ"}</h3>
      {data.ready && <button className="secondary" disabled={busy || !data.active && !peer}
        onClick={() => run({ action: data.active ? "disconnect" : "connect" })}>
        {data.active ? "直接接続を停止" : "直接接続をオンにする"}</button>}
    </div>
    {message && <p className="notice" role="status">{message}</p>}
    {data.active && <div className="share-tools">
      <div><b>この PC の共有　{data.enabled ? data.automaticOnly ? "自動のみ" : "オン" : "オフ"}</b>
        <p>{automatic ? "起動時と直接接続の再開時は自動共有の相手にだけ送信します。" : "起動時は送信オフ。受信は続きます。"}</p></div>
      {data.enabled && data.automaticOnly && manual && <button className="primary" disabled={busy || dirty}
        onClick={() => run({ action: "resume" })}>手動の相手にも送信</button>}
      <button className={data.enabled ? "secondary" : "primary"} disabled={busy || !data.enabled && (dirty || !manual && !automatic)}
        onClick={() => run({ action: data.enabled ? "pause" : "resume" })}>
        {data.enabled ? <><Pause />{automatic ? "すべての共有を一時停止" : "共有をオフにする"}</> : "共有をオンにする"}</button>
    </div>}
    {!data.ready && <p>同じ LAN や VPN につながる Windows PC 同士で、許可した作業を共有できます。まず両方の PC で証明書を作成してください。</p>}
    <div className="share-tools direct-name">
      <label>PC の表示名<input value={display} maxLength={40} onChange={e => rename(e.target.value)} /></label>
      <button className={data.ready ? "secondary" : "primary"} disabled={busy || !alias.safeParse(display.trim()).success ||
        data.ready && display.trim() === data.name} onClick={() => run({ action: "setup", name: display.trim() })}>
        {data.ready ? "名前を保存" : "この PC の証明書を作成"}</button>
    </div>
    {data.ready && <>
      <details className="direct-add" open={!peer || !!candidate}>
        <summary>証明書の交換・PC の追加</summary>
        <div className="direct-print"><b>この PC の指紋</b><code>{data.fingerprint}</code></div>
        <p>各 PC で公開証明書を保存し、相手に WorktreeBoard.peer を渡します。相手から受け取ったファイルは別のフォルダに置いてください。</p>
        <div className="share-tools">
          <button className="secondary" disabled={busy} onClick={() => file("export")}>公開証明書を保存</button>
          <button className="secondary" disabled={busy || dirty} onClick={() => file("inspect")}>相手の証明書を読み込む</button>
        </div>
        {candidate && <Address key={candidate.token} data={data} run={run} candidate={candidate} busy={busy} />}
      </details>
      {peer && <>
        <div className="direct-peers"><h3><Monitor />登録した PC</h3>
          <button className="link" disabled={busy} onClick={() => run({ action: "refresh" })}><RefreshCw />再接続</button>
        </div>
        <div className="peer-options">{data.peers.map(p =>
          <button key={p.pc} aria-pressed={p.pc === peer.pc} disabled={busy || dirty && p.pc !== peer.pc}
            onClick={() => select(p.pc)}><strong>{p.name}</strong><small>{p.status}</small></button>)}</div>
        <details key={peer.pc} className="direct-add">
          <summary>{peer.endpoint.role === "dial" ? "接続先" : "接続を待つ相手"}　{peer.endpoint.remote}　/　TCP {peer.endpoint.port}</summary>
          <Address data={data} run={run} peer={peer} busy={busy} />
          {remove !== peer.pc ? <button className="link" onClick={() => confirm(peer.pc)}>登録を解除…</button> :
            <div className="share-tools"><button className="secondary" onClick={() => confirm("")}>キャンセル</button>
              <button className="danger" disabled={busy} onClick={() => run({ action: "remove", pc: peer.pc })}>
                {peer.name} の接続と登録を解除</button></div>}
        </details>
        {peer.reports.map((r, i) => <small key={i}>{r}</small>)}
        <Choose key={peer.pc} board={board} peer={peer} busy={busy} run={run} editing={editing} />
      </>}
    </>}
  </section>;
}
