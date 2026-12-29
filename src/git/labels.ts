import type { Integration } from "./model.ts";

export const labels: Record<Integration["state"], string> = {
  same: "比較先と同じ", included: "履歴内", mapped: "対応表で確認", candidate: "同等の変更候補",
  outside: "履歴外", pending: "判定保留",
};

export const reasons: Record<Integration["reason"], string> = {
  inspecting: "詳細を取得中",
  same: "同じ先端", ancestor: "祖先", mapping: "旧IDが一致", tree: "同じツリー", patches: "全パッチ一致",
  partial: "一部のパッチが一致", merge: "マージを含む", different: "先端が未包含",
  no_target: "比較先未設定", unborn: "初回コミット前", shallow: "浅い履歴", unrelated: "共通祖先不明",
  bare: "bare 管理元", missing: "一覧に登録なし", git: "Git 取得失敗", timeout: "時間切れ", too_large: "出力上限超過",
  invalid_output: "Git 出力不正", different_repository: "管理先不一致", duplicate: "重複登録", unavailable: "取得不可",
  unstable: "走査中に変化", index_missing: "index 不在", index_locked: "index 更新中", external_filter: "外部フィルター",
  submodule: "サブモジュールあり", prunable: "所在要確認", missing_ref: "比較先不在", identity_conflict: "管理先の重複",
};
