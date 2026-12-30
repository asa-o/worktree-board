import type { Activity } from "../board/model.ts";
import type { BoardReport, Stage } from "../contracts.ts";

export const orders = ["要確認を優先", "最終活動順", "件名順"] as const;
export const scopes = ["すべて", "メインのみ", "追加のみ"] as const;
export const products = { claude: "Claude Code", codex: "Codex", user: "利用者" };
export const stages: Record<Stage, string> = {
  unreported: "未報告", researching: "調査中", designing: "設計中", implementing: "実装中",
  awaiting_test: "検証待ち", testing: "検証中", awaiting_review: "レビュー待ち", reviewing: "レビュー中",
  awaiting_merge: "取り込み待ち", on_hold: "保留", done: "完了", cancelled: "中止",
};
export const results: Record<NonNullable<BoardReport["verification"]>["status"], string> = {
  unreported: "未報告", not_run: "未実施", running: "実行中", passed: "成功", failed: "失敗", partial: "一部のみ",
};
export const states: Record<Activity, string> = {
  idle: "待機", running: "処理中", permission: "承認要求", awaiting_answer: "回答待ち", question_handled: "対応済み",
  awaiting_action: "操作待ち", action_handled: "対応済み",
  stopped: "応答終了", interrupted: "中断",
  failed: "応答エラー", ended: "セッション終了", moved: "移動済み", stale: "更新途絶",
};
