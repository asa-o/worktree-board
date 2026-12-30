# 今の Firebase Hosting で独自ドメインだけからボードを使う案

2026年12月30日　設計と一時的な試作まで。製品には未反映。[検索除外](firebase-operations.md#検索結果に載せないための設定)は別途実装済み。例には架空のドメインを使う。

## 使う人から見た動作

**通常の Firebase Hosting を維持する。** 本人が使う URL は一つにする。PC の起動、スマホ、共有管理に共通で、プロジェクトごとの設定は増やさない。

| 開いた場所 | 画面 | 閲覧・管理 API |
| --- | --- | --- |
| `https://board.example.com` | 未ログインなら Google ログイン、本人確認後はボードまたは共有管理 | 許可されたアカウントの操作だけに応答 |
| 標準の `web.app` と `firebaseapp.com`、プレビュー、ほかのホストやポート | 「Not Found」のみ。ログイン、PC 接続、通知の登録を開始せず、転送もしない | 通常のブラウザからの要求は 403 |
| 送信元の情報がない、または `null` | ブラウザ用 API を直接呼び出した場合 | 403 |

[同じサイトには複数の URL がある](https://firebase.google.com/docs/hosting/multisites)ため、標準 URL でも HTTP 200 の HTML と起動用スクリプトが届く。「Not Found」は画面の表示で、HTTP 404 を意味しない。静的ファイル、公開設定や[認証用の予約パス](https://firebase.google.com/docs/hosting/reserved-urls)は直接取得できる。そこに共有データ、秘密、許可アカウント一覧を入れない。配信サービスの移行は不要。

## 実装する際の境界

1. **画面を起動する前に判定する。** [ボード](../src/remote/index.html)と[共有管理](../src/remote/manage.html)の初期 HTML を空の表示領域と判定用スクリプトに絞る。JavaScript が無効でもログイン画面を出さない。[ビルド時](../firebase/web.ts)に埋め込んだ許可先と [`location.origin`](https://developer.mozilla.org/en-US/docs/Web/API/Location/origin) を完全一致で比較する。不一致なら起動 URL のフラグメントとクエリを履歴から外し、停止する。許可先へのリンクも表示しない。
2. **一致したときだけ本体を読み込む。** [動的な import](https://developer.mozilla.org/en-US/docs/Web/JavaScript/Reference/Operators/import) でボードか共有管理を起動する。[Firebase 初期化](../src/remote/client.ts)、[PC 接続](../src/remote/Computer.tsx)、通知、マニフェストの処理を判定前に走らせない。旧 URL に登録済みの [Service Worker](../src/remote/sw.ts) は別に動くので、更新時にも許可先を確認し、旧配信先の購読停止と通知クリックの無効化を検証する。
3. **サーバーでも拒否する。** [閲覧・管理 API](../firebase/functions/src/http.ts) は現在も `Origin` が `BOARD_WEB_ORIGIN` と異なる場合、データ処理の前に 403 を返す。ここに独自ドメインの HTTPS オリジンを一つだけ設定する。ブラウザ外では送信元を偽装できるため、[ID トークンの検証](https://firebase.google.com/docs/auth/admin/verify-id-tokens)、失効・アカウント許可・操作権限の確認、[Firestore の直接読み書き拒否](../firebase/firestore.rules)を維持する。PC からの同期用 `ingest` はブラウザを拒否し、端末資格で認証する既存の経路を維持する。

## 切り替え

- 独自ドメインの接続と TLS を確認する。[Google ログインの手順](https://firebase.google.com/docs/auth/web/google-signin)に従い、Firebase Auth の承認済みドメインと OAuth の戻り先 `https://board.example.com/__/auth/handler` を設定する。独自ドメインを `authDomain` に使う。旧設定の整理は新しいログインと再認証の確認後に行う。
- 公開先は[リポジトリ外の接続先設定](firebase-environment.md)に一度指定し、各 PC に同じ設定を配る。[配備時の固定値チェック](../firebase/config.ts)を更新し、Web 設定と照合する。[PC 起動先](../src/board/cli.ts)、[埋め込み許可元](../src/board/server.ts)、画面の判定、API で同じ値を使う。URL 入力や受信したヘッダーから許可先を決めない。設定不正時に標準 URL へ接続情報を送らない。試験専用のループバックは本番に含めない。
- 切り替え後、開いたままの旧画面でも新たなデータ取得が拒否されることを確認する。既に取得済みの画面は遠隔から消せない。PC の送信資格とデータは維持する。端末によって再ログイン、ホーム画面への追加、通知の再許可が必要になる。障害時は画面、API、PC 起動先の旧設定を一組で戻す。

## 試作の検証記録

`0b0f055` のソースを一時領域に展開して検証した。ほかの機能の作業中の変更は含めていない。

- Chrome 159 でネットワークを模擬し、同じビルドの `/`、`/index.html`、`/manage.html` を開いた。許可先の3経路でログインボタンを確認。標準2種、プレビュー、別サブドメイン、似たドメイン、別ポート、HTTP の7種類 × 3経路では「Not Found」のみ。起動用とビルドツールの補助スクリプトは読み込んだ。ログインボタン、PC のフレーム、公開設定の取得、外部 API 通信、Service Worker 登録の呼び出しはなく、模擬の接続情報もアドレス欄から消えた。
- 既存の API ハンドラーを直接呼び出した。上記7種類と `null`、送信元なしの9種類で、概要取得・履歴要求・許可一覧・事前確認の計36件が 403。許可先では未認証の3件が 401、事前確認が 204。計40件で期待値に一致した。
- 認証済みの実データ、既存の通知購読、実ドメイン、実機、配備後の動作は未検証。製品実装時は上記の試験を自動化し、許可取り消し、旧画面からの再取得、PC 同期、通知の移行も確認する。
