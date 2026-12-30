# 個人用 Windows 版を1台から更新する

## 配布する PC で

[Firebase の設定](firebase-environment.md)と CLI のログイン、[ビルド環境](../desktop/README.md#ビルド-pc-に用意するもの)を用意した Windows PC を1台使う。初回にルート、`desktop`、`firebase/functions` の依存関係を入れておく。以後は配布したいソースのルートで、同じ Windows ユーザーから実行する。

```powershell
npm run deploy:windows
```

このコマンドは **実際に Web と Windows 版を Firebase Hosting に公開する**。既存の配備設定から対象を読み、版番号を自動で進める。Functions や Rules は変更しない。Web だけを更新する場合は同じ PC で[従来の配備準備](firebase-operations.md#配備前の確認と一時領域)を使う。最後に配備が成功した Windows 版を自動で含める。

- Windows の発行元証明書は使わない。初回に Windows から発行元不明と表示される場合がある。配布物は公開ファイルで、本人のログイン情報や PC の資格情報を含めない。
- 自動更新の照合用に初回だけツールが鍵を作る。配布元の Windows ユーザーで保護し、更新時も入力やファイルの受け渡しは不要。[保存場所](firebase-environment.md)の消去や配布元 PC の交換で鍵が使えなくなった場合は各 PC で再導入が必要になる。

## 使う PC で

1. Git が入った Windows 11 x64 で自分のボードを Edge または Chrome で開き、「この PC をセットアップ」から入手する。自分の URL と配布した版を確認する。Windows の保護で実行できない場合は[手動起動](../README.md#手動で起動する場合)を使える。
2. 旧版を手動起動していれば通常終了してからインストーラーを開く。保存先の引き継ぎとログオン時の起動を選び、ブラウザを許可する。閲覧だけの端末は導入不要。

次からは常駐の起動時、ブラウザの接続時と6時間ごとに更新を確認する。急ぐときは通知領域の「更新を確認」を選ぶ。編集中なら保存して設定やメモを閉じる。更新前に控えを作り、起動確認後に切り替える。

## 困ったとき

- 配備に失敗した場合や修正を配り直す場合は、原因を直して同じコマンドを実行する。PC は同じ版や古い版を自動適用しない。
- 更新対象は Node.js、ボード本体、ローカル画面と連携処理。トレイの実行ファイルと連携の固定コマンド自体を交換する場合だけ再導入する。
- 解除はボードと連携製品を終了し、`%LOCALAPPDATA%\Programs\Worktree Board\Uninstall.exe` を開く。DB、設定、受信箱、控えと変更済みの連携設定は残す。控えは `%LOCALAPPDATA%\WorktreeBoard\before-update-<ID>`。復旧時は元データを上書きせず[送信の停止と再登録](firebase-operations.md#一時停止復旧終了)を参照。

[試験結果と未確認事項](windows-results.md) ｜ [更新の仕組み](windows-setup.md)
