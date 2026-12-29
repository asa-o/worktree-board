import { createHash } from "node:crypto";
import type { Commit, CommitPage } from "../src/git/graph.ts";

// 画面例の「旅の手帳」。番号は下の配列の行で、第1親と分岐元を指定する。
const rows: [string, number[], ...string[]][] = [
  ["main に地図の検索と旅程の編集機能を取り込む", [30, 1], "main", "origin/main"],
  ["経由地の並べ替えと訪問日のラベルを統合する", [28, 2], "feature/map-search"],
  ["地図を開き直したときに前回の表示範囲を復元する", [3]],
  ["経由地の一覧から地図上のピンを選べるようにする", [4]],
  ["訪問日を変更した直後にラベルを更新する", [5]],
  ["地図のピンに訪問日のラベルを表示する", [6]],
  ["時差のある地域を移動したときの日付を確認する", [7]],
  ["旅程に追加した地点の並び順を保存する", [8]],
  ["検索候補の表示とキーボード操作の変更を統合する", [18, 9]],
  ["検索結果の文字サイズを調整する", [10], "feature/place-filter", "origin/feature/place-filter"],
  ["地名の読み方と別名を検索する処理を取り込む", [16, 11]],
  ["地名の読みを検索用に正規化する", [12], "fix/kana-search"],
  ["長い地名の検索候補を一行で表示する", [13]],
  ["地域名を含む候補の表示順を見直す", [14]],
  ["空白区切りで複数の条件を検索できるようにする", [15]],
  ["検索語が空のときは最近の履歴を表示する", [16]],
  ["選択した候補の背景色を変更する", [17]],
  ["検索欄の入力を Esc キーで解除できるようにする", [18]],
  ["旅程表の印刷レイアウトの変更を統合する", [24, 19]],
  ["日付が変わる場所で区切り線を表示する", [20], "feature/print-layout"],
  ["印刷プレビューで余白を調整する", [21]],
  ["日ごとに経由地と移動時間を集計する", [22]],
  ["旅程表を印刷するときに地図の縮尺を合わせる", [23]],
  ["印刷用の配色を追加する", [24]],
  ["経由地を地図の中心に移動する操作を追加する", [25]],
  ["旅程に同じ場所を複数回登録できるようにする", [26]],
  ["旅の開始日と終了日を編集できるようにする", [27]],
  ["日付の入力にカレンダーを使う", [28]],
  ["旅行ごとに使う地図の設定を保存する", [29], "develop", "origin/develop", "release/test"],
  ["テーマの選択を設定に追加する", [30]],
  ["旅の手帳の初版を公開する", [31], "v1.0.0"],
  ["行き先を一覧に表示する", [32]],
  ["旅の手帳を作成する", []],
];

const id = (index: number) => createHash("sha1").update("sample/" + index).digest("hex");
export function graphSample(): CommitPage {
  const commits: Commit[] = rows.map(([subject, parents, ...refs], i) => ({
    id: id(i), parents: parents.map(id), subject, author: i % 3 ? "haru" : "sora",
    committedAt: new Date(Date.UTC(2026, 11, 29, 4, 12 - i * 34)).toISOString(),
    refs: refs.map(name => ({ name, kind: name.startsWith("origin/") ? "remote" : name.startsWith("v1") ? "tag" : "branch" })),
  }));
  return { version: "sample", commits, more: false, shallow: false };
}
