# Windows 版の開発試験

[実装計画](../docs/windows-setup-plan.md) ｜ [実測と制約](../docs/windows-results.md)

W0 は通常版に接続しない試験専用。ダウンロード配布や普段の PC への導入には使用しない。既存の開発用ボードは従来の起動方法で使える。

## ビルド PC に用意するもの

- Windows 11 x64、Git for Windows、Node.js 24.18.1 x64 と同梱 LICENSE、npm 11.16.0。実行ファイルとライセンスは [ビルド処理](build.mjs)で SHA-256 を固定している。
- Rust / Cargo 1.97.0 の `x86_64-pc-windows-gnu` と [WinLibs GCC 16.2.0 UCRT POSIX SEH r3](https://github.com/brechtsanders/winlibs_mingw/releases/tag/16.2.0posix-23.1.3-14.0.0-ucrt-r3) の mingw64/bin。Rust 同梱の self-contained リンカーは指定しない。
- [NSIS 3.11](https://github.com/tauri-apps/binary-releases/releases/download/nsis-3.11/nsis-3.11.zip) の makensis.exe とプラグイン。取得時の ZIP の SHA-256 は `c7d27f780ddb6cffb4730138cd1591e841f4b7edb155856901cdf5f214394fa1`。
- 上記のツールをビルド用 PowerShell の PATH で使えるようにする。Tauri 2 は Cargo.lock と専用の package-lock.json から取得する。ブラウザ試験には Chrome、Edge、親プロジェクトの Playwright Core が指定する Firefox が必要。
- Sandbox 試験には Windows Sandbox と wsb.exe が必要。既存の仮想環境やエージェントの設定を変更しない。

## W0 の再現

リポジトリのルートで実行する。

```powershell
npm ci --ignore-scripts
npm ci --prefix desktop --ignore-scripts
npm run check
npm --prefix desktop run check
npm --prefix desktop run build
```

最後に表示された試験フォルダー名を指定する。例は架空の名前。

```powershell
.\desktop\sandbox.ps1 -Build w0-ABC123
```

- [ビルド](build.mjs)は同梱 Node.js、WebView2Loader、Tauri の試験親、ボードと連携の JS、ローカル画面、架空の接続先をまとめる。利用側に Rust、npm、ソースは不要。Git は同梱しない。ビルドは毎回別の領域に作り、実際の署名環境変数を使わず、一時鍵の秘密部分は VM に渡さず破棄する。配布先、更新の公開鍵と版番号は試験用。Windows のコード署名や Hosting 更新は行わない。
- [署名検査](src/bin/verify.rs)は試験鍵をコンパイル時に組み込み、同じビルドの読み取り専用領域にある2版だけを扱う。Tauri CLI の更新署名とその署名対象の版を照合する。検証器自体はビルド担当が用意した信頼済みの試験器具。任意の配布元から取得したファイルを実行する用途には使えない。
- [試験](sandbox.ps1)は新規の隔離環境だけに接続する。試験版、Git と[試験スクリプト](guest.mjs)は読み取り専用で渡し、書き込みは新規の結果フォルダーだけに許可する。初回の導入、更新、強制終了、復旧は使い捨ての標準ユーザーで行う。終了時に今回の Sandbox を破棄する。記録は段階・件数・所要時間・ツールの版・エラー分類に限る。
- [ブラウザ試験](browser.test.ts)の HTTPS 応答・権限指定は試験用で、鍵の保存と署名、別タブ・再起動、ループバック通信は実際のブラウザを使う。実アカウントのログインや PC 登録は行わない。

## W1 の常駐版と試験

W1 も検証専用。**実ユーザーの既定 DB と設定を開く機能があるため、既存 PC への導入には使わない。** W0 と同じ前提で次を実行する。試験フォルダー名は最後の出力に合わせる。

```powershell
npm --prefix desktop run build:resident
.\desktop\sandbox.ps1 -Build w1-ABC123
```

- 固定位置に Tauri とローダー、その下の `versions/0.0.1/` に同梱 Node.js、実行用 JS と画面を置く。ビルド、署名とインストールは通常の `npm ci` や `npm run check` から独立している。W0 の架空の接続先は W1 には入れない。試験は未設定で開始する。
- 対話導入の初回だけログオン登録を尋ねる。無人導入では確認・登録・自動起動を行わない。後から通知領域のメニューで登録・解除、画面の表示、診断の確認、停止時の再検査と終了ができる。登録は現ユーザーの `Run` の専用値のみで、同じ名前の別定義は置き換えない。Windows 側で無効になっている場合は有効化を強制しない。
- ログオン引数は `--logon`。ログオン時はブラウザを開かない。通常の起動と二重起動は既存の画面を開くよう依頼する。URL は子から直接ブラウザに渡す。子の診断は固定の状態名だけを親に送り、親のパイプが閉じたら監視と HTTP を停止して DB を閉じる。Git、ポート、DB の問題は再検査まで停止。予期しない終了は1・2・4秒待ち、4回目の連続失敗で停止する。60秒以上稼働すると短時間の失敗回数をリセットする。
- [Sandbox 試験](resident-guest.mjs)は試験専用バイナリを別途 VM 内にコピーし、ログオン登録・解除、ポート競合と再検査、通常終了を確認する。続いて実際の常駐アプリを起動し、親の異常終了、二重起動、子の異常終了時の再試行回数を確認する。試験用バイナリは NSIS に含めない。

### T04 の実ログオン確認

サインアウトしてもデータを保持する使い捨て Windows 11 x64 の標準ユーザーと Git を使う。実環境のアカウント、DB、ブラウザ設定は渡さない。

1. ビルドした W1 の `input` を読み取り専用で渡し、同じビルドの `verify.exe 0.0.1 check` が成功した直後に `0.0.1/BoardProbe-x64.exe` を対話起動する。登録を選んで、ボードが開き、通知領域に状態が出ることを確認する。
2. 画面を閉じ、サインアウトから再ログオンする。手動起動せず、端末ウィンドウもブラウザも開かず、常駐アプリと同梱の子が各1件であることを確認する。トレイから開き直して、同じ保存先を参照していることを確認する。
3. トレイでログオン起動を解除し、明示終了する。再ログオン後は両プロセスが0件であること、手動起動しても登録が復活しないことを確認する。試験後は VM を破棄する。
