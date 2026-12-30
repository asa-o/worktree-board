# Worktree Board の Firebase 連携　実装セッション用作業指示書

[概要](../README.md) ｜ [設定ファイルと公開範囲](firebase-environment.md) ｜ [実装計画と受け入れ試験](firebase-plan.md)

**現在の起動方法**　Firebase のボード上で共有のオン・オフを切り替える。`npm run board -- --local` はデバッグ用。[開発 PC で使う](firebase-operations.md#開発-pc-で使う)を参照。

**初期版**　F0〜F5 のローカル実装と短時間試験を実施。[検証記録](firebase-results.md)と[導入・停止・復旧](firebase-operations.md)を参照。個別の環境の運用状況は公開文書に記録しない。

**統合ボードの続き**　[画面](unified-board.md)、[通信契約](unified-board-sync.md)、[F6〜F12 の実装と検証](unified-results.md)を確認する。既存の v1 の許可を維持し、配備・切り戻しには[運用手順](firebase-operations.md)を使う。以下の初回実装用の依頼文と手順は F0〜F5 の記録。

## 次のセッションに渡す依頼文

> この指示書と AGENTS.md を読み、Firebase への複数 PC 集約、本人用 PWA、スマホ通知を実装してください。完了済みの範囲を確認し、未着手なら F0 から順に進めてください。公開リポジトリに実環境の情報を残さず、Functions は 256 MiB・0.25 vCPU から始めてください。実設定がなくても、架空のデータとエミュレーターで進められる実装・試験は続けてください。各段階の結果と未確認事項を記録し、文書・試験を含めて日本語でコミットしてください。

## 開始時の確認

1. `git status --short --branch` と `git log -3 --oneline` で現在地を確認し、既存変更を保護する。[開発指針](../AGENTS.md)、[全体の計画](implementation-plan.md)、[全体設計](firebase.md)を読む。設計書作成時点はローカル版の段階5。F0〜F5 の実装はまだない。再開時はコードと検証履歴で判断する。
2. 専用 Firebase プロジェクトは利用者が作成済み。新しく作らない。表示名だけでは配備先を特定できない。実際の ID、リージョン、課金、権限、Auth、FCM、端末の状態は未確認。実値の入手前でも F0 から開発可能。
3. **GitHub で公開する前提**で、[環境設定の配置とコミット範囲](firebase-environment.md)に従う。実設定を要求するセットアップや自動デプロイを `npm ci`、`npm run check`、`npm run board` に組み込まない。
4. この指示書による実装はローカル開発・試験・コミットまで。実プロジェクトの変更、課金設定、デプロイ、実 PC 登録、実プッシュ、GitHub への push は別途依頼された範囲で実施する。実環境に依存する確認だけを未確認として残す。

## 実装順

| 段階 | 作るもの | 確認すること |
| --- | --- | --- |
| F0 | `src/cloud-contract/` に厳密な入出力型と架空の例。`firebase/` にポータブルな CLI 設定、Rules、索引、Functions の土台。エミュレーター起動と試験用コマンドを整備 | `demo-worktree-board` 固定で Auth・Firestore・Functions・Hosting を接続。FCM は代替送信。実設定を読まない。エミュレーター停止時は失敗させる。C1・C2 の基盤を試験 |
| F1 | `firebase/functions/` に認可と登録 API、`src/cloud/` に PC 登録と DPAPI 保護、`src/remote/` に本人ログインと登録画面 | C2・C3。所有者なし、別 UID、別 PC、失効済み、直接の DB 操作を拒否。書き込み専用の PC に他の PC の情報を返さない |
| F2 | [同期契約](firebase-sync.md)の許可項目抽出、別 DB で再送、死活、変更検出、受信 API、削除復旧。`src/board/cli.ts` と `service.ts` は確定後の接点だけ追加 | C4〜C7。2台の同名ブランチ、逆順、欠番、応答喪失、オフライン解除、上限超過。クラウド障害時にもローカル版を維持 |
| F3 | PWA の集約一覧、詳細、通知履歴、既読、設定。ローカル版とビルドを分離。通信途絶の点検と[通知判断](firebase-notifications.md)を実装 | C8〜C10。狭幅・広幅・200%と更新後の選択。応答停止、作業完了、検証、Git、所在、通信状態を混同しない |
| F4 | Web Push 登録・解除、Service Worker、通知先と配信履歴、期限・重複・再試行、テスト通知。Web SDK と Admin SDK の FID 対応を対で確認 | C11・C12 は代替送信でも再現。C13 は実機でしか確認できない部分を区別。ロック画面に開発情報を出さない |
| F5 | 負荷・復旧試験、運用手順、停止・解除、使用量確認。実導入は対象が指定されたときに行う | C14・C15。ローカル版の P1 とクラウド分を分離。費用、実機、長時間試験は測定条件付きで記録 |

初回の作業では、まず既存の送信例を C1 の試験データにして、未知の項目・パス・生の ID を弾くところまでを通す。現行の `BoardRow` や画面の表示用タイトルをそのまま送らない。受け入れ条件は [C1〜C15 の詳細](firebase-plan.md)を優先する。

## Functions の初期割り当て

第2世代の全関数で次の値をコードに明記する。HTTP、Firestore の作成トリガー、定期点検のすべてが対象。個別に登録する前に共通設定を適用し、各エクスポートの最終設定も試験する。

```ts
import { setGlobalOptions } from "firebase-functions/v2";
import { defineString } from "firebase-functions/params";

setGlobalOptions({
  region: defineString("BOARD_REGION"),
  memory: "256MiB",
  cpu: 0.25,
  concurrency: 1,
  minInstances: 0,
  maxInstances: 1,
});
```

- `BOARD_REGION` は接続先の `region` と同じ値を使う。エミュレーターは試験用の値を明示し、実環境の入力を求めない。
- `250m` 相当は数値の `0.25`。CPU を省略するとこのメモリ量でも既定は1 vCPU。`gcf_gen1` は256 MiB では割り当てが異なる。[Firebase の CPU 設定](https://firebase.google.com/docs/functions/manage-functions)と [GlobalOptions](https://firebase.google.com/docs/reference/functions/2nd-gen/node/firebase-functions.globaloptions) を参照。
- [1 vCPU 未満の条件](https://docs.cloud.google.com/run/docs/configuring/services/cpu)に従って同時処理数を1とし、リクエスト単位の課金で運用する。Functions の世代と Cloud Run の実行環境の世代は別の設定。`maxInstances` は関数ごとの上限で、[一時的に超える場合](https://docs.cloud.google.com/run/docs/about-instance-autoscaling)もある。排他や請求上限には使わない。
- HTTP は入力上限と短い期限を設定し、受領の確定後に通知する。トリガーに無制限の再試行を設定しない。定期点検は1分間隔の1ジョブにまとめ、索引で期限到来分だけを取得。件数と処理時間を制限して続きは次回へ回す。再試行のために関数内で待機し続けない。

### 増量を決める手順

小さい割り当てで処理が長引くと、消費量が増える場合もある。同じ入力と台数で、関数ごとに呼び出し数、コールドスタート、処理時間の95パーセンタイル、メモリのピーク、429・再試行、通知の遅延を比較する。[課金対象のインスタンス時間](https://cloud.google.com/run/pricing)と割り当て vCPU の積を概算に使い、実際の使用量と請求も確認する。

| 症状 | 最初に確認すること | 必要な場合だけ変える値 |
| --- | --- | --- |
| メモリ不足・強制終了 | 全件取得、巨大な応答、同時に保持するバッチの大きさ | 該当関数のメモリを512 MiBへ。CPU は0.25を維持 |
| CPU が飽和し C14 の遅延目標を超える | 重複処理・再計算・過大な変換。DB や通信の待ち時間と分ける | 該当関数だけ0.5 vCPUで再測定。改善が足りなければ1 vCPUも比較 |
| 直列待ちで429や滞留が続く | 送信の集中、再送間隔、点検の処理件数 | 該当関数だけ最大2インスタンスを比較。同時処理を増やす実験は1 vCPU以上で行う |

一度に変更する項目は1つ。改善がなければ戻す。変更理由、変更前後の測定条件と使用量、戻す条件を検証記録に残す。実配備したときは [第2世代の serviceConfig](https://docs.cloud.google.com/functions/docs/reference/rest/v2/projects.locations.functions) から CPU・メモリ・同時処理・最小最大インスタンスだけを照合する。環境変数を含む応答全体を保存しない。

## 各段階の終了時

- `npm run check` と追加した範囲の試験を実行する。画面変更時は `npm run test:ui` に加えて対象の PWA も検証し、README の画像には架空データを使う。
- 公開用試験に、実設定なしでの起動、エミュレーターの停止、接続先の不一致、ブラウザ向け成果物に架空のサーバー専用値が混入していないこと、全関数の割り当ての確認を含める。機密情報を使って漏えい試験をしない。
- 対象だけをステージし、[公開範囲の確認](firebase-environment.md)を行ってからコミットする。段階・コミット・試験結果・実環境で未確認の項目・次の着手箇所を引き継ぐ。
