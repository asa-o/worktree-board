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
