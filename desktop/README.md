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
- ログオン引数は `--logon`。ログオン時はブラウザを開かない。通常の起動と二重起動は既存の画面を開くよう依頼する。URL は子から直接ブラウザに渡す。子の診断は固定の状態名を親に送り、親のパイプが閉じたら監視と HTTP を停止して DB を閉じる。Git、ポート、DB の問題は再検査まで停止。予期しない終了は1・2・4秒待ち、4回目の連続失敗で停止する。60秒以上稼働すると短時間の失敗回数をリセットする。
- [Sandbox 試験](resident-guest.mjs)は試験専用バイナリを別途 VM 内にコピーし、ログオン登録・解除、ポート競合と再検査、通常終了を確認する。続いて実際の常駐アプリを起動し、親の異常終了、二重起動、子の異常終了時の再試行回数を確認する。試験用バイナリは NSIS に含めない。

### T04 の実ログオン確認

サインアウトしてもデータを保持する使い捨て Windows 11 x64 の標準ユーザーと Git を使う。実環境のアカウント、DB、ブラウザ設定は渡さない。

1. ビルドした W1 の `input` を読み取り専用で渡し、同じビルドの `verify.exe 0.0.1 check` が成功した直後に `0.0.1/BoardProbe-x64.exe` を対話起動する。登録を選んで、ボードが開き、通知領域に状態が出ることを確認する。
2. 画面を閉じ、サインアウトから再ログオンする。手動起動せず、端末ウィンドウもブラウザも開かず、常駐アプリと同梱の子が各1件であることを確認する。トレイから開き直して、同じ保存先を参照していることを確認する。
3. トレイでログオン起動を解除し、明示終了する。再ログオン後は両プロセスが0件であること、手動起動しても登録が復活しないことを確認する。試験後は VM を破棄する。

## W2 の接続試験

開発中の常駐版を同じ手順でビルドする。独自ドメインを設定済みで、同じ通信版のサイトを用意した環境だけが対象。接続先がない PC はローカル表示のままになる。Web の本番配備や、実データのある PC への導入はしない。

- トレイの「ブラウザを追加」で5分間だけ受け付ける。トレイに出るポートだけを使い、開いた画面で接続を選ぶ。別のブラウザを使う場合は、そのブラウザから同じサイトの「この PC を接続」を選ぶ。確認番号が一致した場合だけ30秒以内に Windows の確認画面で許可する。
- 「今回だけ接続する」では次のログイン用の許可を残さない。通常の許可は既定のブラウザに限らず、許可したプロファイルの同じアカウントで使える。サイトのデータを削除したときやログアウト後は、トレイで再度許可する。
- 「この PC」の「切断」はそのタブだけを終了する。切断ボタンにポインターを合わせると許可 ID の先頭8文字を確認できる。トレイの「ブラウザの許可を取り消す」で該当する ID を選ぶと、その許可で開いた他のタブも切断する。送信の停止・PC の登録解除は別の操作。
- トレイと子の専用パイプでポート、許可 ID の一覧、確認要求の識別子・番号・今回限りかどうかと、それに対する判断をやり取りする。秘密鍵、API の鍵、Google の認証情報は流さない。PC の許可は現ユーザーの DPAPI で保護し、既定のデータ領域の `desktop/browsers/` に DB とサイト別に保存する。復号できない場合は既存のファイルを上書きしない。
- [Firebase の試験準備](../docs/firebase-operations.md#実設定を使わずに確かめる)後、`npm run test:firebase` で一時プロファイルとエミュレーターを使用する。ビルド後に接続だけ再試験する場合は `node firebase/emulate.ts --browser`。Chrome 側の署名、鍵の再読込と PC の DPAPI を実際に使い、トレイでの判断は試験入力で代替する。
- Sandbox では架空の接続先を試験中に設定し、インストールした子の専用パイプに試験入力を渡す。使い捨て VM の外で `resident-guest.mjs` を直接実行しない。

## W3 の初回導入試験

架空のプロジェクト・リージョン・ドメインをビルド時に検査し、同梱する実行コードに組み込む。W1 用の `build:resident` は引き続き接続先を含めない。どちらも使い捨て鍵の試験版で、Windows の発行元署名はない。既存の PC に導入しない。

```powershell
npm --prefix desktop run build:setup
.\desktop\sandbox.ps1 -Build w3-ABC123
npm run build:functions
npm run build:remote
node firebase/emulate.ts --browser w3-ABC123
```

- `w3-ABC123` はビルド出力のフォルダー名に置き換える。同じビルドの検証器と署名を使い、Sandbox で検査した試験版だけを一時 Hosting の試験に使う。ブラウザ試験の引数はローカルの W3 試験用フォルダー名のみ。検証器やダウンロードしたインストーラーをブラウザ試験から実行しない。
- [インストール試験](setup-guest.mjs)は使い捨ての標準ユーザーで署名済み NSIS を導入し、空の設定、旧形式、同じ接続先、リージョン・プロジェクト・ドメインがそれぞれ異なる設定で、同梱の子を2回ずつ起動する。既存の接続先が異なる場合はボードを開かない。
- [取得の試験](../firebase/test/browser.ts)は Hosting エミュレーターの一時ディレクトリにだけ配布物を置き、本人が取得した内容を元の試験版と照合する。版情報がない通常の試験では、取得できない旨を案内する。[登録の試験](../firebase/test/setup.ts)は一時 Git の登録から共有承認までを操作し、承認後の応答を1回失わせる。
- 架空ドメインとエミュレーターは別環境。試験用の PC を実ユーザーのサイトに登録しない。サイト全体の配備と署名鍵の管理、互換版を保持する手順は W5 以降で扱う。

## W4 の固定コマンドの試験

```powershell
npm --prefix desktop run build:integration
.\desktop\sandbox.ps1 -Build w4-ABC123
$env:WTB_PROBE_BUILD = 'w4-ABC123'
try {
    npm run probe:activity -- codex denied
    npm run probe:activity -- codex untrusted
    npm run probe:activity -- claude denied
    npm run probe:progress
} finally { Remove-Item Env:\WTB_PROBE_BUILD }
```

- ビルド出力名に置き換える。W4 は W3 の試験用接続先を使い、初回用の常駐版に加えて2版目の実行領域を別に署名する。どちらも試験用のため通常の PC にインストールしない。
- [試験用コマンド](src/bridge.rs)はインストール直下の `worktree-board-bridge.exe`。引数は製品名と用途だけ。版情報は同じ場所の `active-version.txt` から読み、[同梱コード](bridge.ts)で既定の DB を使う。新旧のコマンドの重複は[設定差分](../src/activity/install.ts)で検出する。
- Sandbox では実際のインストーラーを使う。常駐側の次版への切り替えは[試験コード](guest.mjs)から行う。配布後の自動切り替えは W6。実行中の固定コマンドや旧版の Node.js が開いている間は上書き・削除しない。
- 製品試験ではローカルで構築した実行領域を[試験用ホーム](../src/probe/lab.ts)に複製する。実製品の CLI に対して試験専用の固定応答を返し、信頼設定の変更を含めて一時ホームだけで行う。普段の設定と DB は使わない。環境変数を省略すると従来どおりソースから起動する。

### トレイでの確認

W4 の試験版は、トレイの「製品との連携」で Codex または Claude Code のフックと MCP をそれぞれ選ぶ。本人が「追加内容を確認」「解除内容を確認」を選び、対象ファイルと定義を読んでから適用する。既定の選択は「いいえ」。製品を閉じてから操作し、控えは本人専用の場所に保管する。

- Codex は `CODEX_HOME` または `%USERPROFILE%\.codex` の `hooks.json` と `config.toml` を対象にする。Claude Code のフックは `CLAUDE_CONFIG_DIR` または `%USERPROFILE%\.claude` の `settings.json`、ユーザー範囲の MCP は既存の `.claude.json` に限る。後者は既定ではユーザープロファイル直下、設定ディレクトリを指定した場合はその直下を確認する。[Claude Code の設定](https://code.claude.com/docs/en/settings)と [MCP の範囲](https://code.claude.com/docs/en/mcp)を参照。
- 設定ホームが未作成の場合は、初めに対象製品の設定場所を確認する。Claude Code の独立した `worktree-board-mcp.json` がある場合、ユーザー設定への追加を見送る。旧コマンドと競合する場合も自動では置き換えない。別の場所にある手動設定や起動引数は本人が確認する。
- 製品の信頼設定は変更しない。追加後は「確認待ち」と案内する。製品を再起動し、新しい会話から[連携診断](../docs/phase-5.md#integration)で受信と報告を個別に確認する。解除は選んだ種類の控えが特定できる場合だけ。後から変更した部分を残す。
- Sandbox では仮のホームと設定を使い、確認ダイアログへの応答を試験用パイプで代替する。旧 DB の自動移行はまだ行わない。
