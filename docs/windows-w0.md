# W0　Windows 常駐版の試作と検証

> 旧 Windows 版の記録。0.2.0 の共有設定と試験は [LAN・VPN での直接接続](windows-direct.md)を参照。旧クラウドの接続・配備手順は廃止した。

[完成時の設計](windows-app.md) ｜ [段階と受け入れ条件](windows-plan.md) ｜ [狭い画面](windows-w0-narrow.png)

以下は W0 時点の記録。現在の操作と試験は [W1 の一覧と詳細](windows-w1.md)を参照。

2026年12月31日。Windows x64 で「この PC」を動かすための試作。未署名の実行ファイルとユーザー単位の NSIS インストーラーを作成し、ビルドした本体と同梱ファイルを一時フォルダに複製して試験した。実環境へのインストールや既存 Web 版からの切り替えは行っていない。

![同梱した画面を架空のデータで表示](windows-w0.png)

## 試す手順

1. Git と WebView2 がある Windows x64 で、ビルド後の `src-tauri/target/release/worktree-board.exe` を開く。隣の `runtime` フォルダと、生成された場合は `WebView2Loader.dll` も必要。利用時の Node.js、npm、ソース、開発サーバー、Firebase 設定は不要。
2. **試験用の** Git リポジトリのルートを絶対パスで入力し、「登録して走査」を押す。下書きは閉じてもウィンドウ内に残る。アプリ全体を終了すると消える。試作には登録解除の画面がないので、日常のリポジトリはまだ登録しない。
3. メインと追加の場所、先端の件名、比較先との関係、変更・未追跡・競合の件数を確認する。「再取得」は Git を再走査する。取得失敗や監視停止は別に表示する。
4. 閉じるとトレイに戻る。トレイから表示、再取得、設定、終了を選べる。ログオン時起動は利用者が設定した場合だけ有効にし、`--tray` で画面を開かずに起動する。2回目の起動は既存画面を前面に出す。起動引数から操作は引き受けない。
5. 共有、フック・MCP の導入画面は未実装。試作は Google に接続しない。従来の Web 版はそのまま使える。

保存先は `%LOCALAPPDATA%\net.worktree-board.desktop\`。専用の `board.sqlite`、`board.sqlite.json`、`board.sqlite.hooks` を使う。旧版の DB、受信箱、クラウド設定は参照・変換・削除しない。旧版で登録したプロジェクトも別扱いになる。

## ビルドと試験

開発環境には Windows x64 版 Node.js 24.12 以上の 24 系とその隣の LICENSE、Git、Rust と Windows 向けリンカー、WebView2 を用意する。Tauri のビルド時に NSIS が必要になる。コード署名用の証明書や鍵は設定しない。

```powershell
npm ci --ignore-scripts
npm run test:windows
npm run package:windows
npm run test:windows:host
npm run probe:windows:performance
npm run probe:windows
```

- `build:windows` は [既存アイコン](../src/remote/public/board.svg)からの生成、React のビルド、実行中の Node とライセンスの複製、[常駐用](../src/windows/core.ts)と[連携用](../src/windows/helper.ts)の JS の作成を行う。各ビルドは Web 版の dist を変更しない。配布するファイルは [Tauri の設定](../src-tauri/tauri.conf.json)に列挙した。
- `package:windows` は上記の処理を含む。出力先は `src-tauri/target/release/bundle/nsis/`。今回の試験は Rust 1.101.0 の x86_64-pc-windows-gnu、WinLibs GCC 16.2、Tauri 2.13.1、Node.js 24.18.1。MinGW の既定マニフェストと Tauri が重なったため、試験用コンパイラーの specs の endfile から `default-manifest.o` の自動追加を省き、Tauri のものだけを埋め込んだ。通常環境の PATH とコンパイラー設定は変更していない。MSVC、ARM64、x86 のビルドは未試験。
- 配布用の Node 本体には公式のライセンス文書を添付。JS 依存のライセンスも `runtime/NOTICE.txt` に収録。Tauri は MIT または Apache-2.0。公開配布の前に Rust の推移依存と WebView2 再配布物の表示を含めた最終確認を行う。
- `test:windows` は Chrome、`test:windows:host` は PowerShell 7 と対話可能な Windows デスクトップを使う。後者は同名のアプリが起動していたら中止する。一時コピーに限り親子を強制停止し、最後にトレイから通常終了する。画像の更新時だけ `BOARD_WINDOWS_IMAGES=1` で前者を実行する。
- `probe:windows` には Node と同じ場所に導入した Firebase CLI と Java が必要。Auth・Firestore エミュレーターをループバックで起動する。試験用 Rules と SDK は別ビルドで、一時フォルダに限って使う。実際の設定やログイン情報は不要。

## 対応と試験結果

| 項目 | 確認したこと |
| --- | --- |
| 共通基盤・T01 | [Rust ホスト](../src-tauri/src/main.rs)で単一起動を先に登録。ローカルの main ウィンドウのみに許可したコマンドを公開し、外部への遷移と新規ウィンドウを拒否。Web 版の HTTP 配信、SSE、iframe を使わない |
| W01〜W03 の試作 | [既存サービス](../src/board/service.ts)を SQLite の排他下で起動。直接入力・保存・初回と定期の走査・一覧・再取得まで。別の作業フォルダから同梱版を起動し、Git の index、HEAD、設定ファイルの内容を走査前後で照合。別プロセスの書き込みロック取得を拒否 |
| T01 通信 | UTF-8 の改行区切り。版1、単調増加する要求 ID、操作ごとの引数、応答の版と ID を照合。要求 32 KiB、応答 4 MiB まで。初回 15 秒、通常 35 秒、終了待ち 5 秒。未対応版・順序違い・未知の操作・余計な引数・過大な要求・不正な UTF-8 を拒否。変更の通知は起動世代・連番・対象 ID のみ。購読後に一覧を取得し、欠番と世代交代でも取り直す |
| T01 Windows 実機 | [自動試験](../test/windows-host.ps1)でトレイ起動、二重起動、WebView2 での Git 一覧、閉じる、再表示を確認。子の終了から 2・4・8 秒の間隔で再起動し、連続失敗時は停止。手動で再試行して復帰。親の強制終了で子が残らず、再起動後も登録を保持。トレイの「終了」で双方が終了コード 0 |
| W04・W05 の起動口 | 同梱の `board-node.exe` から `helper.mjs` を hook または mcp と製品名で起動。DB の任意指定は不可。空入力のフック終了と MCP 初期化の往復を確認。実製品の設定は変更していない |
| T02 認証 | 試験用の一時ポート（旧版の`src/windows/probe/oauth.ts`）で PKCE、state、固定した戻り先、複数コードの拒否、取消・時間切れ・正常時の閉鎖を確認。ブラウザと Google のコード交換を試験関数に置き換えた |
| T02 直接接続 | 同梱 Node での独立試験（旧版の`src/windows/probe/sdk.ts`）で架空の Google 資格と PC 用カスタムトークンを別の Firebase App に設定。再認証、ID トークン更新、一覧購読、通信停止中の別接続での受領取得、再接続後の更新、相互の読み取り拒否を確認。ログアウト後の拒否、アカウント変更時のメモリキャッシュ破棄と旧ユーザーの文書へのアクセス拒否も確認 |
| 画面と回帰 | 1440・1024・390・320px の Chrome で長い件名、幅変更時の入力保持、監視停止・復帰、外部通信なしを確認。試作の試験 5 件、SDK 試験 1 件、実機試験に成功。`npm run check` は 199 件成功、リンク作成不可で 3 件スキップ。`npm run test:ui` は 43 件成功、Firefox 未導入で 1 件スキップ。OAuth の 2 件は check と試作の両方に含む |

### 実測

- 未署名の本体 12.80 MiB、未署名の NSIS インストーラー 25.66 MiB。同梱した Node 単体は 88.25 MiB。
- 一時 Git 1 プロジェクト・2 場所、トレイ起動から受信箱の準備まで 1.29 秒。本体と監視プロセスのワーキングセット合計は表示時 95.7 MiB、非表示時 95.7 MiB。各 2 秒間の CPU 時間は 15.6 ms と 0 ms。WebView2 の別プロセスや走査中の Git は集計外。1 回の短時間測定。
- [Web 版と同じ一時 Git](../test/performance.ts)で 4 プロジェクト、メイン 4 件、追加 100 件、追跡 6,656 ファイル、未追跡 20 ファイル。[計測用のクライアント](../test/windows.performance.ts)から約 100 ms 間隔で標準入出力を通じて一覧を要求した。初回と保存済みを各 1 回計測。画面の描画や Rust の中継を含まないため、T04 の表示目標の合否には用いない。

| 起動条件 | 全 104 件の初回応答 | 走査完了の確認 | 走査中の一覧応答の 95 パーセンタイル |
| --- | ---: | ---: | ---: |
| 空の DB | 1,157 ms | 17,151 ms | 13 ms（151 回） |
| 保存後の再起動 | 281 ms | 15,714 ms | 12 ms（140 回） |

### W3 後の T02 追加確認

`npm run probe:windows` で 同梱 Node の試験（旧版の`src/windows/probe/sdk.ts`） 4件が成功。接続先は同じ PC の Auth・Firestore Emulator に限定し、試験専用の Rules（旧版の`src/windows/probe/firestore.rules`） と架空の資格を使用した。

- **閲覧許可の期限と解除**　期限切れを拒否し、有効な間に一度読み取った後で通信を止めて許可を解除した。切断中に購読すると前回の値をメモリから読める。再接続では更新を受け取れず、ID トークンを更新しても権限エラーとなり、閲覧用アプリを作り直すと前回値も残らなかった。端末用の受領欄は引き続き読み取れた。
- **プロキシ経由の復帰**　試験プロセスの `grpc_proxy` にループバックの HTTP CONNECT プロキシを指定。中継先を Firestore Emulator のみに固定した。購読中にトンネルを切断し、新しいトンネルで同じ購読が受領欄の更新を受け取るところまで確認した。
- **期限後に更新を拒否された場合**　Auth Emulator の架空の閲覧者だけを無効化し、試験プロセスの時刻をトークン期限の直後まで進めた。SDK が閲覧者をサインアウトし、別の端末用のトークンは引き続き更新できた。実ユーザーの権限や OS の時計は変更していない。
- **試験の範囲**　上記の無効化は架空のアカウントで確認した。実ユーザーの一括失効やプロキシ設定の変更は行わない。

### T02　Windows の実ログイン試験

この試験は手動で実行する。通常の `check`、`probe:windows`、アプリの起動、インストーラーには入らない。Firebase Authentication へのログインに限り、Firestore への接続、端末登録、配備を行わない。初回ログインで別の利用者を作らないよう、既存の Web 版で使用中の Google アカウントを選ぶ。

1. [設定の配置](firebase-environment.md)に従って用意した接続先と Web 構成に対し、同一プロジェクトの [Google デスクトップ用 OAuth](https://developers.google.com/identity/protocols/oauth2/native-app) の JSON を `%LOCALAPPDATA%\WorktreeBoard\firebase\windows\google-desktop.json` に置く。Web 用のクライアントはそのまま残す。構成、認証画面の画像、トークン、認証 URL は Git や試験記録に残さない。
2. `npm run build:windows` で同梱 Node を用意し、`npm run probe:windows:login -- --check` を実行する。ネットワークを使わず、設定の形式、プロジェクト ID、アプリ番号、認証ドメインを照合する。独自ドメインの指定がない旧構成では同じプロジェクトの標準ドメインに限り認める。Web 版の配備条件は変更しない。
3. `npm run probe:windows:login -- --login` で実際に接続する。既定ブラウザの代わりに Zen を使う場合は、そのシェルだけで `BOARD_ZEN_EXE` に Zen の実行ファイルの絶対パスを指定する。ログインと再認証で同じ本人のアカウントを選ぶ。各回の制限時間は5分。取り消し・時間切れではポートを閉じ、再試行には新しい要求を使う。
4. 「試験用の閲覧セッションを終了しました。」までを確認する。Google からの応答を受け取ったというブラウザ表示だけでは Firebase へのログイン成功とは判断できない。

起動処理（旧版の`src/windows/probe/run-login.ts`）は実行中の Node と同じ同梱版を照合し、一時フォルダに試験用コードだけを生成する。実認証試験（旧版の`src/windows/probe/login.ts`）は Google の ID トークンを [Firebase の認証](https://firebase.google.com/docs/auth/web/google-signin) に渡し、強制更新した Firebase トークンの対象と利用者、再認証後の同一性を確認する。認証状態はメモリ内に限定し、アカウント情報や SDK の生のエラーを出力しない。

#### 試験記録

- **実環境で確認済み**　Windows x64 と Zen で設定の照合、Google のデスクトップ OAuth、同梱 Node からの Firebase ログイン、トークン更新後の発行対象・利用者の一致、同じ利用者での再認証、ログアウトが成功した。初回は5分で期限を迎え、新しい要求で完了。実アカウントの他のセッションは失効させていない。
- **自動試験**　型検査を含む `npm run check` は205件、`npm run test:windows` は26件、`npm run probe:windows` は4件成功。共通と Windows の両方に含む認証試験5件（旧版の`test/windows-oauth.test.ts`）では、戻り先の検査、取消・時間切れ、別プロジェクトや別アプリ番号の拒否、Google の交換先と返却値、ブラウザ起動失敗時の秘匿とポート閉鎖を確認した。
- **別途確認**　業務用プロキシの認証・TLS、実サービス側での期限切れ・失効は未検証。今回の W4 着手にあたり実機のスリープ復帰試験は対象外とした。

### 残件

- W1〜W3 の結果は[Windows 版の実装計画](windows-plan.md)を参照。実機の接続試験で残る項目は上記の通り。試験 Rules は製品用に配備しない。新旧通信量と反映遅延の比較は送信経路の実装後に行う。
- 実際の標準ユーザーへの新規インストールと更新、ログオン時の登録・解除と再ログオン、WebView2 未導入の環境、長時間の常駐と復旧は未確認。T01 の更新と T15 は W6 の配布試験でも確認する。
