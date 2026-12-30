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
