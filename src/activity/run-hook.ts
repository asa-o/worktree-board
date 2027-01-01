import { source } from "../contracts.ts";
import { readJson } from "../probe/input.ts";
import { receive, type OutsideReceiver } from "./receive.ts";

// 登録先の開始通知を保存できた場合に限り、仮名の参照と固定の報告手順を返す。
export async function runHook(outside?: OutsideReceiver) {
  const timeout = setTimeout(() => process.exit(0), 1800);
  process.stdout.on("error", () => process.exit(0));
  try {
    const product = source.safeParse(process.argv[2]);
    const root = process.argv[3];
    if (product.success && root && process.argv.length === 4) {
      const observedAt = new Date().toISOString();
      const event = await receive(root, product.data, await readJson(process.stdin), observedAt, outside);
      if (event?.kind === "turn.started" && event.turnRef && !event.uncertain && !event.parentKey) {
        const additionalContext = "Worktree Board が利用できる場合、開始時に board_context で turnRef=" + event.turnRef +
          " の作業を確認。開始場所と異なるワークツリーで作業する場合は、作業先が分かった時点で必ず同じ turnRef と" +
          " worktreePath（実際の作業先のフォルダまたはその中の設計書の絶対パス）を一緒に board_context に指定し、その結果で報告。参照だけの場所には移さない。" +
          "段階変更・検証・中断・引き継ぎ・終了時に board_report で同じ turnRef、機能名、段階、次の作業、確認・未確認範囲を報告。" +
          "作業先の主作業を続ける場合は先端変更や判断待ちがあっても create は使わず、同じ taskId と最新の版（expectedRevision）を指定。" +
          "同じ内容や秘密、会話の引用は送らない。利用できない場合も本来の作業を続ける。";
        process.stdout.write(JSON.stringify({ hookSpecificOutput: { hookEventName: "UserPromptSubmit", additionalContext } }));
      }
    }
  } catch {
    // 受信失敗でも元の処理を続ける。
  } finally {
    clearTimeout(timeout);
  }
}
