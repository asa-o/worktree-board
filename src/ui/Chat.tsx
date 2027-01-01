import { createContext, useContext, useState } from "react";
import { ExternalLink } from "lucide-react";
import type { BoardRow, Session } from "../board/model.ts";
import type { Task, ReportRecord } from "../progress/model.ts";
import { products } from "./view.ts";

type Target = Pick<Session, "source" | "key"> | Pick<Task, "taskId" | "revision"> | Pick<ReportRecord, "requestId">;
type Item = Session | Task | ReportRecord;

export const ChatActions = createContext<{
  open: (row: BoardRow, target: Target) => Promise<void>;
  warn: (message: string) => void;
} | null>(null);

function targetOf(item: Item): Target | null {
  if ("key" in item) return item.parent ? null : { source: item.source, key: item.key };
  if (!item.session || item.source === "user") return null;
  return "requestId" in item ? { requestId: item.requestId } : { taskId: item.taskId, revision: item.revision };
}

// 一覧の行自体は詳細表示ボタン。稼働・段階のマウス操作と同じ機能を詳細のボタンでも提供する。
export function useChatShortcut(row: BoardRow) {
  const actions = useContext(ChatActions);
  return (item: Item) => {
    const target = targetOf(item);
    if (!actions || !target) return {};
    return {
      title: products[item.source] + " のチャットを開く",
      onClick: (event: React.MouseEvent) => {
        event.stopPropagation();
        actions.warn("");
        void actions.open(row, target).catch(e => actions.warn(e.message));
      },
    };
  };
}

export function ChatButton({ row, item }: { row: BoardRow; item: Item }) {
  const actions = useContext(ChatActions);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const target = targetOf(item);
  if (!actions || !target) return null;
  return <div className="chat-action">
    <button disabled={busy} onClick={async () => {
      setBusy(true);
      setError("");
      actions.warn("");
      try { await actions.open(row, target); }
      catch (e) { setError((e as Error).message); }
      finally { setBusy(false); }
    }}>{busy ? "履歴を照合中…" : products[item.source] + " でチャットを開く"}<ExternalLink aria-hidden="true" /></button>
    {error && <small role="alert" className="warning">{error}</small>}
  </div>;
}
