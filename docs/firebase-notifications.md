# スマホ通知とボード内の履歴

[全体設計](firebase.md) ｜ [同期とデータ契約](firebase-sync.md) ｜ [準備・実装・試験](firebase-plan.md)

初回リリースの対象。外出中に確認が必要になったことを知らせ、帰宅後にも何が起きたかを追えるようにする。**通知の記録を先に保存し、FCM はその記録への入口とする。** PC がオンラインなら、スマホで一覧を開いていない間も通知を送る。PC との通信途絶だけはクラウドで判定できる。

## 1. 通知の判断表

通知履歴は共有開始から有効。プッシュは端末で明示的に有効化した後に限る。以下の「標準」は有効化直後の配信設定。「選択」は履歴を残し、該当の種類を選んだ端末にだけ配信する。

| 事象 | 記録・通知する条件 | プッシュ |
| --- | --- | --- |
| 承認要求 | 親の最初の照会から10秒後も同じ承認待ち。[ローカル表示](automation.md#承認要求の表示)と同じく連続した照会は1件。処理再開後の照会は改めて10秒待つ | 標準 |
| 応答エラー | 親の `turn.failed` が確定。ツール単体の失敗と区別 | 標準 |
| 検証失敗 | 採用報告で `verification.status` が `failed` へ遷移 | 標準 |
| 判断が必要 | 採用報告で `on_hold` へ遷移、または未解決の報告競合・関連付け待ちが新規に発生 | 標準 |
| レビュー待ち・検証待ち | 採用報告で `awaiting_review / awaiting_test` へ遷移 | 標準 |
| 作業完了 | 採用報告が `done` へ遷移。検証状態と取り込みは別表示 | 標準 |
| 今回の報告なし | 親の `turn.stopped` または `turn.question` の後、60秒待ってもローカルの `missingReport` が同じ応答で真 | 標準 |
| 通常の応答終了 | 親の `turn.stopped` または `turn.question` から60秒後、報告あり、かつ同じ応答で上記の報告通知がない | 選択 |
| 取り込み待ち・中止・応答中断 | `awaiting_merge / cancelled` への遷移、または親の `turn.interrupted` | 選択 |
| 通信途絶 | サーバーで最終通信から10分以上。PC ごとに一度。再接続したら次回を許可 | 選択 |
| 長期停滞 | ローカルの設定日数に従って `stalledSince` が新たに付いたとき | 選択 |

### どの情報を根拠にするか

- [稼働イベント](../src/activity/store.ts)は `held IS NULL` の親だけが応答の通知元。子の終了、過去の Stop、セッション終了、`tool.failed` 単体から、作業完了・検証失敗を作らない。製品が承認要求を送らない場合は推測しない。
- [進捗報告](../src/progress/store.ts)は実際に採用された版を同じ作業の直前の採用版と比較する。未報告から最初の該当段階への遷移を含む。`conflict / pending / outdated` の内容を採用済みの結果として配信しない。保留の採用時は採用版で評価する。
- 報告1版につき通知は最大1件。失敗、判断待ち、レビュー・検証待ち、完了、その他の順に優先し、同時に変わった段階と検証を履歴に併記。手動訂正は履歴のみ。複数の作業場所に同じ作業の版が表示されても通知は増やさない。
- 同じ応答かの照合は PC 内で製品・セッション・応答参照を使う。60秒の猶予中に後着の報告、別の応答への切り替え、承認解消があれば再評価する。報告が保留されたときは「判断が必要」を優先。時間経過後に報告が届いた場合、通知には発生時点の事実、詳細には最新の状態を示す。
- [PC の現在値](firebase-sync.md)と通知候補を別に扱う。短時間に「検証失敗 → 成功」と進んでも、履歴には失敗を1件残す。送信前に解決済みならプッシュしない。承認・未報告・停滞のような状態依存の通知は送信前に現在も有効か照合する。照合不能時は履歴だけにする。
- 同期前から存在する状態、PC がオフライン中にためた10分以上前の事象、時刻の整合が確認できない事象を一斉に鳴らさない。初回は履歴も作らず、以後は最大24時間・1枠500件までの未送信候補を保持。超過時は古い候補を落とし、件数を診断する。直近の応答を確認できるよう最新状態の同期は続ける。

たとえば10時に応答が終了し、10時00分40秒に同じ応答のレビュー待ち報告を受理した場合、レビュー待ちを1件だけ通知する。10時01分の点検で「今回の報告なし」も「通常の応答終了」も送らない。報告が10時01分を過ぎて届いた場合は、すでに作った「今回の報告なし」を履歴に残し、最新の作業詳細では解消を示す。

## 2. スマホの登録と解除

1. HTTPS の閲覧用 PWA にログインする。通知を使わなくても全機能を閲覧できる。API の対応状況、Service Worker の可否、OS の権限を確認する。初回対象は Android の Chrome。iPhone・iPad は [iOS / iPadOS 16.4 以降のホーム画面 Web アプリ](https://webkit.org/blog/13878/web-push-for-web-apps-on-ios-and-ipados/)を前提に、Firebase SDK との組み合わせを実機で判定する。
2. 「この端末で通知を受け取る」を押したときだけ権限を求める。拒否されたら再要求を繰り返さず、設定の案内と履歴を表示する。テスト通知は別の明示操作とする。
3. [FCM Web の登録手順](https://firebase.google.com/docs/cloud-messaging/web/get-started)に従う。Web Push 用の公開 VAPID 鍵と既存の Service Worker 登録を指定。`onRegistered` を先に購読し、`register` で取得した Firebase Installation ID（FID）を所有者 API に送る。クライアントと [Admin SDK の fid 指定](https://firebase.google.com/docs/cloud-messaging/send/admin-sdk)を一緒に固定・検証する。登録情報や VAPID 秘密鍵をログに出さない。
4. 通知先にはブラウザ別のランダムな登録 ID、FID、登録世代、別名、最終登録日時、対象 PC・グループ・種類、休止時間帯と IANA タイムゾーンを持たせる。既定は全対象・標準の種類・休止なし。最大5端末。日付をまたぐ休止にも対応し、休止中の通知は履歴だけ。解除後のまとめ送りはしない。
5. 再起動時のコールバックと FID 変更時に同じ登録 ID を更新する。FID が変わる場合は世代を進める。同じ FID の二重登録を防ぐ。権限取消、登録解除、ログアウト時はサーバーで無効化し、[unregister](https://firebase.google.com/docs/reference/js/messaging)・ローカル購読情報の整理を行う。明示的に再許可するまで自動再登録を禁じる。
6. オフラインのログアウトではローカルの表示と認証を先に消し、サーバー側の解除が未確認と知らせる。紛失した端末は別の端末から配信を解除し、必要なら Auth のセッションも失効させる。送信済みの通知は回収できない。[無効になった FID](https://firebase.google.com/docs/cloud-messaging/manage-tokens) は送信時の世代と一致するときだけ無効化し、未更新90日でも整理する。

## 3. 重複・順序逆転・未達を扱う

配信直前にも、報告や承認待ちなどの状態を共有枠の最新の一覧で照合する。検証失敗の後に成功した場合や照合できない場合は履歴を残して配信を見送る。[試験と未確認の実機動作](firebase-results.md)を参照。

```mermaid
sequenceDiagram
  participant P as PC
  participant A as 受信 API
  participant D as Firestore
  participant N as 送信処理
  participant W as スマホ
  participant V as 所有者 API
  P->>A: 現在値と通知候補
  A->>D: 通番・現在値・新規通知を一括確定
  D-->>A: 確定
  A-->>P: 受領した通番
  D-->>N: 通知作成のトリガー
  N->>D: 有効性の再確認と送信権の確保
  N->>W: FCM で通知 ID だけ送る
  N->>D: 宛先ごとの受理・再試行・無効を記録
  W->>V: 本人確認後に詳細を取得
```

1. PC は候補の原因（作業 ID と版、または応答と事象の組、継続状態なら発生回）に1つのランダム ID を割り当て、再送でも維持する。通知本文と参照 ID は分離する。`signals` の共通項目は `id, kind, placeId, source, occurredAt`。採用版がある場合だけ `taskId, revision, stage, verification` を添える。解決済み等は `historyOnly: true` で抑止できる。自由文や FCM 宛先を送信元に指定させない。
2. 受信 API は `deviceId + slotId + signal.id` のダイジェストを通知 ID とし、新規だけを作る。通信途絶は1分間隔の定期点検で最終受理通番と時刻を再照合し、PC と途絶世代の組で一度だけ作る。登録後に一度も通信していない PC は除く。途絶の発生時刻は最終通信の10分後。PC 単位の通知は枠や作業への参照を持たず、PC の設定だけで対象を判定する。
3. [Firestore の作成トリガー](https://firebase.google.com/docs/functions/firestore-events)は重複・順序逆転があり得る。[定期点検](https://firebase.google.com/docs/functions/schedule-functions)の多重起動にも備える。通知作成時に有効な対象端末と世代を確定。送信者はトランザクションで対象ごとに60秒の処理権を取得し、確定後に有効な枠・端末・設定・既読・期限を再確認して送る。古い処理権からの結果は反映しない。
4. 成功は「FCM 受理」と記録する。[端末に届いた保証はない](https://firebase.google.com/docs/cloud-messaging/customize-messages/setting-message-lifespan)。一時失敗や途中停止は `nextAttemptAt` から定期点検で回収。1分、2分、4分の待機に乱数を加え、[429 の Retry-After](https://firebase.google.com/docs/cloud-messaging/scale-fcm) を優先。発生から10分で新規送信を終え、Web Push の TTL も残り秒数以下にする。無効な宛先や設定エラーは自動再試行の対象外。
5. 同じ端末・枠での連続通知は60秒間に最大3件までとし、超過分は履歴で確認できるようにする。最終送信の直後に処理が停止すると重複し得るため、ブラウザでも ID で重複を抑え、OS 通知には同じ ID を `tag` として使う。履歴は一意に保つ。オフライン・拒否・休止・失敗のいずれでも既読を代行しない。

## 4. ロック画面と通知先の開き方

- FCM は[エンドツーエンド暗号化ではない](https://firebase.google.com/docs/cloud-messaging/customize-messages/set-message-type)。データのみのメッセージに、版と意味を含まない通知 ID だけを入れる。通知 ID も開発情報を復元できない値とする。トピックへの一斉配信は使わない。
- [前面では onMessage、背面では onBackgroundMessage](https://firebase.google.com/docs/cloud-messaging/web/receive-messages)を使う。前面はアプリ内の案内と再取得、背面は Service Worker の `showNotification` に一本化。OS には「Worktree Board」「確認が必要な作業があります」の固定文だけを出す。通常終了などにも同じ文言を使用する。
- `notificationclick` を FCM の読み込み前に登録。形式を検証した ID から同一オリジンの `/#/notifications/{noticeId}` だけを構築する。既存ウィンドウがあれば前面に戻す。外部 URL や任意の操作を受け取らない。
- ログインを求められた場合は復帰先の ID だけを一時保持する。本人確認と閲覧許可を通過し、詳細の表示に成功してから既読とする。作業場所が消えた場合は発生時の記録を表示。期限切れ・権限解除・不明 ID は内容を返さず通知一覧へ案内する。
