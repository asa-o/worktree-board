# Firebase 連携の実装と検証

[実装順と受け入れ条件](firebase-plan.md) ｜ [設定の配置](firebase-environment.md)

## F0　通信契約と試験環境

Windows、Node.js 24、JDK 21（JAVA_HOME）、Node と同じ場所にグローバル導入した Firebase CLI 15.39.0 を使用。リポジトリ直下で次を実行する。実設定やログインは不要。

```powershell
npm ci --ignore-scripts
npm --prefix firebase/functions ci --ignore-scripts
npm run check
npm run test:firebase
```

後者は CLI 用の空のユーザー領域、架空の環境変数、ローカル専用ポートを使う。Firestore エミュレーターの初回取得にはネットワークが必要。公開用の契約を変更したら送信例も更新する。

- C1 の基盤で同期仕様の JSON、未知キー、制御文字・パス・生 ID、重複行、上限、配備先の不一致を検査。通常の検査は103件成功、環境依存3件省略。Web 13.5.1 の onRegistered と Admin 14.7.0 の fid 型を照合。
- C2 の基盤で Auth・Firestore・Functions・Hosting を同一の demo-worktree-board で起動。直接の読み書きと未認証の HTTP 呼び出しを拒否。停止後に試験単体が失敗することも確認。Windows の隔離環境で一時ファイルの削除が拒否されたため通常環境でも実行し、片付けまで成功。
- 第2世代の関数定義でリージョン・実行アカウントの指定、256 MiB、0.25 vCPU、同時処理1、最小0・最大1を検査。実配備・実送信なし。次は F1 の本人確認・登録。

## F1　本人確認と登録

通常は無効。送信 PC には [配置仕様](firebase-environment.md)の接続先だけを準備し、`npm run board -- --share` で起動。「プロジェクト設定」→「共有」で任意項目を選び、送信例を確認する。登録情報を本人用画面に貼り付け、枠ごとに共通プロジェクトを選んで許可する。別名は自分で決める。既存の PC に枠を追加するときも同じ手順。送信開始は F2 で接続する。

- C1〜C3 で秘密を含む架空の行、初期行、対象外、DPAPI 往復、別 UID、所有者未設定、古い再認証、セッション失効、ダイジェスト・枠・任意項目の流用、2台の個別失効を検査。所有者 API は Google と UID、失効を毎回確認。Firestore の利用者向けアクセスは引き続き拒否。
- 通常の Windows 環境で `npm run check` 109件、`npm run test:ui` 23件成功。Chrome の起動時だけ Windows のユーザーディレクトリを認識させ、毎回新しい試験プロファイルを指定。エミュレーター試験3件成功。本人用ビルドの Google 模擬ログインと登録画面を390・1024・1440pxで確認。実アカウントと実 PC は未使用。
