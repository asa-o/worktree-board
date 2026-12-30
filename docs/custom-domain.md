# 独自ドメインからだけボードを使う

通常の Firebase Hosting を使い、本人が使う URL を一つにそろえる。PC、スマホ、共有管理で共通。プロジェクトごとの指定は不要。例は架空のドメインで、実際の値は[リポジトリ外の設定](firebase-environment.md)にだけ保存する。

| 開いた場所 | ボードと共有管理 | 閲覧・管理 API |
| --- | --- | --- |
| `https://board.example.com` | 未ログインなら Google ログイン、本人確認後は権限に応じた画面 | 許可されたアカウントの操作だけに応答 |
| 標準の `web.app` と `firebaseapp.com`、プレビュー、ほかのホストやポート | 「Not Found」のみ。別の URL への転送なし | ブラウザーからの要求は 403 |
| 送信元なし、または `null` | ブラウザー用 API を直接呼び出した場合 | 403 |

[同じサイトには複数の URL がある](https://firebase.google.com/docs/hosting/multisites)ため、標準 URL でも HTTP 200 で HTML と起動用スクリプトが届く。「Not Found」は画面上の表示。静的ファイル、公開設定や[認証用の予約パス](https://firebase.google.com/docs/hosting/reserved-urls)は直接取得できる。秘密、許可アカウント一覧、作業データはこれらに含めない。[検索除外](firebase-operations.md#検索結果に載せないための設定)も適用する。

## 一度だけ行う切り替え

1. 同じ Firebase プロジェクトの Hosting に独自ドメインを接続し、HTTPS で証明書を確認する。[Google ログインの手順](https://firebase.google.com/docs/auth/web/google-signin)に従い、Firebase Authentication の承認済みドメインに `board.example.com`、Google OAuth のリダイレクト先に `https://board.example.com/__/auth/handler` を登録する。
2. 配備用 PC の `firebase-target.json` の `boardDomain`、`firebase-web.json` の `authDomain` に同じホスト名を指定する。例は `board.example.com`。スキームや末尾のスラッシュは付けない。`projectId` と `region` は変えない。[配備時の検査](../firebase/config.ts)は未指定、不一致、標準ドメインを拒否する。
3. [配備手順](firebase-operations.md)に従い、同じ設定から用意した Hosting と閲覧・管理用 Functions を一緒に更新する。Hosting だけでは旧 URL の API 利用を止められず、Functions だけでは画面の起動先が変わらない。旧設定と旧版は切り戻しに備えて保管する。
4. 各 PC の旧プロセスを終了し、更新した `firebase-target.json` だけを信頼できる経路で配る。新しい PC と旧形式の PC は次のコマンドで一度取り込む。既にドメインが設定された PC では異なるドメインを上書きしない。

```powershell
npm run board -- --import-target "D:\サンプル\firebase-target.json" --open
```

以後は `npm run board -- --open` または登録済みのショートカットから開ける。スマホは独自ドメインを直接開く。以前のログイン状態と通知の許可は別のオリジンに移せないため、必要に応じて再ログイン、ホーム画面への追加、通知の再登録を行う。

- 切り替え確認では、新しい URL でログインと再認証、共有管理、PC 接続、同期を試す。旧 URL ではボードと共有管理が「Not Found」になり、切り替え前に開いた画面からも追加取得できないことを確認する。既に取得したデータは遠隔から消せない。
- 問題があればまず公開先、認証設定、配備した Functions の許可元が一致するか確認する。旧版に戻す場合は PC・Hosting・Functions の対応と権限移行の状態を確認する。標準 URL を許可する旧版に戻すと今回の制限が外れる。独自ドメインの復旧中は `--local` で手元の作業を続けられる。

## 判定の仕組み

- [起動時の判定](../src/remote/start.ts)は[ビルドに含めた許可先](../firebase/web.ts)と [`location.origin`](https://developer.mozilla.org/en-US/docs/Web/API/Location/origin) を完全一致で照合する。初期 HTML にはログイン画面を含めず、一致した場合だけ[ボード](../src/remote/entry.ts)か[共有管理](../src/remote/manage-entry.ts)を読み込む。拒否時は URL のクエリとフラグメントを外し、公開設定の取得、Firebase 初期化、PC 接続、通知登録を開始しない。
- 以前のサイトでは [Service Worker](../src/remote/sw.ts) の更新時や、旧 URL を再び開いたときに通知の購読解除と登録解除を試みる。更新後のワーカーは通知をクリックしても画面を開かない。オフラインの旧端末には更新が届くまで反映されない。
- [閲覧・管理 API](../firebase/functions/src/http.ts) は `BOARD_WEB_ORIGIN` と `Origin` が一致する独自ドメインだけを許可する。試験用ループバックは専用のデモ環境だけで許可する。ブラウザー外では送信元を偽装できるため、[ID トークンの検証](https://firebase.google.com/docs/auth/admin/verify-id-tokens)、失効・アカウント許可・操作権限の確認、[Firestore の直接読み書き拒否](../firebase/firestore.rules)を継続する。
- [PC の起動 URL](../src/board/cli.ts) と[埋め込み許可元](../src/board/server.ts)にも同じ公開先を使う。設定に不備がある場合はローカルで起動し、標準 URL へ接続情報を送らない。別の公開先で起動したプロセスは再表示しない。同期用 `ingest` は従来どおりブラウザーを拒否する。[PC の送信資格](../src/cloud/credentials.ts)と履歴はドメインの追加で作り直さない。

## 検証記録

2026年12月30日。架空の接続先と一時データで検査した。

- `npm run check` の型検査、ビルド、189件が成功。旧形式からの更新、異なる接続先の拒否、登録途中の端末と送信資格の維持、旧プロセスの再表示拒否を確認した。
- `npm run test:ui` の42件が成功。PC の起動先、ドメイン未設定時のローカル起動、Chrome と Firefox からの PC 接続を確認した。Chrome で別途、幅1060px のボード、360px の共有管理のログイン画面と、360px の標準 URL で「Not Found」だけになることを目視した。
- `npm run test:firebase` の配備準備・割り当て・画面3件とエミュレーター22件が成功。[配備物の Chrome 試験](../firebase/test/domain.ts)では幅360・1280pxで `/`、`/index.html`、`/manage.html` を確認。許可した3経路でログインボタンを表示し、標準2種、プレビュー、別サブドメイン、似たドメイン、別ポート、HTTP の7種類 × 3経路で拒否した。
- [API の試験](../firebase/test/recovery.ts)は Auth エミュレーターの有効な本人トークンを使い、許可先での取得成功と許可外の概要・管理・履歴・事前確認の拒否を検査した。旧許可元の環境変数も拒否した。
- 旧通知購読は代替処理で検査した。別途、Chrome 159 の一時プロファイルでループバック上の旧ワーカーを更新し、許可外のオリジンで登録が1件から0件になることを確認した。
- 実ドメインと本番への配備、実際の Google ログイン、物理端末間の確認、実通知、切り戻しは未実施。
