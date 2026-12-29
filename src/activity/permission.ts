import type { DatabaseSync } from "node:sqlite";

// 承認の照会だけでは自動判断と人の操作を区別できない。通知と画面で同じ猶予を使う。
export const permissionDelay = 10_000;

// 同じ応答で照会が続いても最初から数える。ツールの実行を挟んだ次の照会は別の待ち時間にする。
export function pendingPermission(db: DatabaseSync, source: string, session: string, turn: string | null) {
  let first: { id: string; at: string } | undefined;
  const history = db.prepare(`SELECT event_id, observed_at, kind FROM events
    WHERE source=? AND session_key=? AND turn_ref IS ? AND held IS NULL
    AND kind <> 'session.started' ORDER BY seq DESC`);
  for (const event of history.iterate(source, session, turn)) {
    if (event.kind !== "permission.requested") break;
    first = { id: String(event.event_id), at: String(event.observed_at) };
  }
  return first;
}
