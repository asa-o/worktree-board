# 独自ドメインだけでボードを開く案

2026年12月30日　配信制限は設計段階。[検索除外](firebase-operations.md#検索結果に載せないための設定)は先に実装した。以下のドメインは架空の例。実際の値は[リポジトリ外の環境設定](firebase-environment.md)で管理する。

## 目標

PC の起動 URL もスマホのブックマークも `https://board.example.com` に統一する。利用者がプロジェクトごとに公開先を選ぶ操作は増やさない。

- このホストではログイン画面を返す。データを返す前にサーバーで Google の本人確認とアカウントの許可を検査する。
- ほかのホストではボード、共有管理、JS、CSS、公開設定、Service Worker を配信しない。制御できる入口では HTTP 403 または 404 を返し、別ホストへ転送しない。PC の起動 URL には一時的な接続情報が含まれる。
- Firebase 管理下の名前の DNS や TLS 応答自体は止められない。[認証用の予約パス](https://firebase.google.com/docs/hosting/reserved-urls)や、PC の同期専用 API はボードの配信と分けて扱う。

## 配信方法の選択

現在の Firebase Hosting は[同じサイトの各ドメインに同一の内容を配信する](https://firebase.google.com/docs/hosting/multisites)。[ヘッダーや転送の条件](https://firebase.google.com/docs/reference/hosting/rest/v1beta1/sites.versions)はパスに適用される。[予約パスや既存ファイルはリライトより優先される](https://firebase.google.com/docs/hosting/full-config)。独自ドメインの追加、認証の許可ドメイン変更、ブラウザ内の URL 判定だけでは、標準 URL から HTML を取得できる。[架空のホスト名での確認結果](unified-results.md)も参照。

**標準 URL からの配信を止めるなら、Web 部分だけを Firebase App Hosting に移す案を先に試す。** 同じ Firebase プロジェクトの認証、Functions、Firestore と PC の登録を維持する。App Hosting は[独自ドメイン](https://firebase.google.com/docs/app-hosting/custom-domain)を接続でき、[標準ドメインの無効化](https://firebase.google.com/docs/reference/apphosting/rest/v1/projects.locations.backends.domains)をサポートする。従来の Hosting とは別サービスなので、旧サイトの公開ファイルは別途取り下げる必要がある。

採用前に、今の Vite の生成物を安全に配信できること、[ビルドと実行の費用](https://firebase.google.com/docs/app-hosting/costs)、[背後の Cloud Run](https://firebase.google.com/docs/app-hosting/about-app-hosting) の直接 URL の扱いを確認する。標準ドメインを無効にしても、別の入口でファイルが取得できるなら採用しない。その場合は [外部ロードバランサー経由に制限した Cloud Run](https://docs.cloud.google.com/run/docs/securing/ingress) でホストを限定する構成と運用負担を比較する。[従来の Hosting から Cloud Run へのリライト](https://firebase.google.com/docs/hosting/cloud-run)だけでは直接 URL の閉鎖と両立できない。

## 切り替えの順序と確認項目

1. **公開先を一か所で決める。** [配備時の検査](../firebase/config.ts)で、画面の公開元と認証用の `authDomain` を分ける。本人が指定した単一の HTTPS オリジンだけを許し、ワイルドカードや入力された URL からの推測を避ける。[PC の起動先](../src/board/cli.ts)、[埋め込み元の制限](../src/board/server.ts)、[閲覧と管理 API の許可元](../firebase/functions/src/http.ts)に同じ値を使う。同期先や PC の送信資格を変更しない。
2. **架空データで新しい配信先を試す。** TLS と独自ドメインを確認し、新しい配信先にも検索除外と既存の保護ヘッダーを設定する。[Google ログイン](https://firebase.google.com/docs/auth/web/google-signin)の許可ドメインを設定し、ログインと再認証を試す。認証用のドメインも変える場合は OAuth の戻り先と `/__/auth/handler` の提供方法を検証する。従来の Hosting の予約パスが新サービスにもあると仮定しない。
3. **両 PC とスマホを確認する。** 起動、PC 接続、共有管理、許可の追加・解除、履歴、同期を試す。新しいオリジンでの再ログイン、PWA の追加、通知の再許可が必要になる場合がある。許可外アカウントと失効済みトークンを拒否し、許可外の Origin にもデータを返さない。Origin の値だけを本人確認に使わない。
4. **旧配信を閉じる。** 切り戻せるよう旧配備と設定を保全し、旧サイトのボード配信とプレビューを停止する。認証に必要な予約パスへの影響を確認する。標準の `web.app` と `firebaseapp.com`、新サービスの既定 URL、直接 URL の各経路で、キャッシュを含めボードのファイルが返らず、独自ドメインへの転送もないことを確かめる。以後の配備でも自動で再検査する。

現時点では公式仕様、既存の実装、ローカルの配信挙動を確認した。新しい配信先の作成、実ドメインの設定、認証の変更、実機での切り替え試験は行っていない。
