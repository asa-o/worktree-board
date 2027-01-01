import { useState } from "react";
import { ExternalLink, X } from "lucide-react";
import { Modal } from "../../ui/Projects.tsx";
import { stamp } from "../../ui/view.ts";
import type { ChatChoices } from "../protocol.ts";

const reasons = {
  ended: "このセッションは終了通知だけが届き、会話の ID を照合できませんでした。",
  missing: "このセッションの ID に一致するチャットが見つかりません。",
  multiple: "同じセッションに複数のチャットが関連付けられています。",
  archived: "一致するチャットは Claude 側でアーカイブされています。",
};

export type Picker = ChatChoices & { select: (choice: string) => Promise<void> };

export function ChatPicker({ data, close }: { data: Picker; close: () => void }) {
  const [busy, wait] = useState(false);
  const [error, warn] = useState("");
  async function open(token: string) {
    wait(true);
    warn("");
    try { await data.select(token); close(); }
    catch (e) { warn((e as Error).message); }
    finally { wait(false); }
  }
  return <Modal label="Claude のチャット" className="settings chat-picker" close={close}>
    <header><h2>Claude のチャット</h2>
      <button className="icon" aria-label="閉じる" onClick={close}><X /></button></header>
    <p>{reasons[data.reason]}</p>
    {data.choices.length ? <>
      <h3>{data.reason === "multiple" ? "一致した候補" : "同じ作業場所の候補"}</h3>
      {data.reason !== "multiple" && <p>別の会話の可能性があります。題名と更新日時を確認して選んでください。</p>}
      <div className="chat-options">
        {data.choices.map(item => <button key={item.token} disabled={busy} onClick={() => void open(item.token)}>
          <span>{item.title}<small>{item.at ? stamp(item.at) : "更新日時不明"}</small></span>
          <ExternalLink aria-hidden="true" />
        </button>)}
      </div>
    </> : <p>同じ作業場所の候補もありません。Claude Desktop の「Code」で会話を開き、再試行してください。</p>}
    {error && <p className="warning" role="alert">{error}</p>}
    <small>この PC で確認できた Claude の稼働情報 {data.liveCount}件 ・ 履歴 {data.historyCount}件</small>
  </Modal>;
}
