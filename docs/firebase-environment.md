# Firebase の設定ファイルと公開範囲

[実装の作業指示](firebase-handoff.md) ｜ [同期と認証](firebase-sync.md) ｜ [導入と検証](firebase-plan.md)

デバッグ起動（`npm run board -- --local`）、通常のビルド、エミュレーター試験は実設定を読み込まない。`npm run board` は接続先と送信状態、`npm run stage:firebase -- --project <確認済みID>` は配備用の3ファイルを使う。[運用手順](firebase-operations.md)も参照。

## 実値を置く場所

Windows の本人専用、リポジトリ・共有フォルダ・クラウド同期の外に置く。`%LOCALAPPDATA%` は PowerShell では `$env:LOCALAPPDATA`。ファイル名を含む次の構成を使う。

```text
%LOCALAPPDATA%\WorktreeBoard\firebase\
  production\
    firebase-target.json      配備用 PC と各送信 PC
    firebase-web.json         配備用 PC のみ
    firebase-server.json      配備用 PC のみ
  personal\                   個人用配布元の PC で自動生成
    owner.dpapi               配布元の Windows ユーザー用の更新鍵
    current.dpapi             前回成功した版と検査用の公開情報
    windows\<版>\             現行と直前の確定版。配備中断分は次回成功時に整理
  state\<ローカル DB ごとの ID>\
    sender.dpapi              送信 PC が自動生成
    sync.sqlite               同期位置・共有枠・再送待ち
  staging\<配備ごとの ID>\    配備用 PC に一時生成
```

| ファイルとひな形 | 設定値の入手元と用途 |
| --- | --- |
| [firebase-target.json](examples/firebase/firebase-target.example.json) | Firebase コンソールの「プロジェクトの設定」→「全般」で **プロジェクト ID** を確認。`region` は Functions の配備先。`boardDomain` は [Hosting に接続した独自ドメイン](custom-domain.md)。各 PC にはこのファイルだけを配る。送信資格は端末ごとに別途発行する |
| [firebase-web.json](examples/firebase/firebase-web.example.json) | 「全般」→「マイアプリ」の Web アプリの SDK 構成から `projectId / apiKey / appId / messagingSenderId` を転記。`authDomain` は `boardDomain` と同じ独自ドメインにする。`vapidPublicKey` は「Cloud Messaging」→「ウェブプッシュ証明書」の**公開鍵**。通知の導入前は空でよい |
| [firebase-server.json](examples/firebase/firebase-server.example.json) | `ownerUid` は Authentication のユーザー一覧で本人を確認して設定する。`pushEnabled` は配信試験まで `false`。`v2Enabled`、`historyEnabled`、`managementEnabled` は省略時 `true`。追加の送受信、履歴取得、管理操作を個別に停止できる。`serviceAccounts` は受信、所有者 API、配信、定期点検に割り当てる IAM 実行アカウントのメールアドレス。鍵ファイルは不要 |

- ひな形は項目の見本。実環境の準備時は必要なものだけを上の保存先に別名でコピーし、コピー先で編集する。Git 管理下のひな形を実値に書き換えない。スマホへのファイル配置は不要。
- [表示名とプロジェクト ID](https://firebase.google.com/docs/projects/learn-more) は別の項目。作成済みの表示名から ID を推測しない。実配備時には対象 ID、Web 構成、認証ドメイン、CLI の明示的な `--project` 指定を照合する。ドメインは小文字のホスト名だけを指定する。スキーム、ポート、パス、末尾のドット、ワイルドカード、Firebase の標準ドメインは受け付けない。不一致、仮値、`demo-` の ID では実配備を止める。
- 共有無効時は各 PC の送信設定を読まない。対象の変更時に旧 PC の資格情報を新しい送信先へ転用しない。送信先のドメインと受信関数名は実装で固定し、任意 URL やリダイレクトを受け入れない。PC の秘密は現在の Windows ユーザーの DPAPI で保護し、同期用 DB に格納しない。
- `state` は同一 PC の異なるボード DB 間でも分ける。別ユーザー、別 PC、実装用の一時 DB へコピーしない。秘密、対応表、旧キューを失った場合は再登録する。

## 読み込みと配備の境界

[個人用の一括更新](windows-release.md)は `production` の3ファイルを使う。`windowsRequired` と `windows.json` は発行元証明書を使う従来の配布経路専用で、個人版には指定しない。Web のみの配備では `current.dpapi` の情報で[配布物を検査](../firebase/windows.ts)し、`owner.dpapi` を開かない。Hosting には現行版の `downloads/<版>/WorktreeBoard-x64-setup.exe` と `.exe.sig`、`updates/stable/latest.json` を追加する。`personal` フォルダー自体を配備・共有しない。

| 実行場面 | 読み込みを許すもの | 禁止すること |
| --- | --- | --- |
| 開発 PC の通常起動 | サイトの接続先とその PC の送信状態 | Web 構成、所有者 UID、管理者権限を要求すること |
| 試験・公開 CI | 架空の `demo-worktree-board`、一時データ、代替送信処理 | 実環境設定、自動検出した本番認証、実 FCM への切り替え |
| PWA と Service Worker | Web 用の上記6項目、リージョン、公開する API の接続先 | サーバー設定、PC の秘密、ログ、開発 PC のファイルをビルドへ渡すこと |
| Functions の配備 | 対象、許可する Web オリジン、所有者 UID、配信可否、実行アカウント | 管理鍵をコードやアーカイブに同梱すること。ブラウザから所有者を指定すること |

1. **PWA**　Firebase の [Web 用 API キー](https://firebase.google.com/docs/projects/api-keys)などは公開されたクライアントから読める。用途と制限を確認し、実値は配備時だけ許可リストで注入する。[Vite の公開変数](https://vite.dev/guide/env-and-mode)にサーバー設定を入れない。`process.env` 全体や JSON 一式の埋め込みは禁止。許可 UID の判定はサーバー側で行う。
2. **配備用ディレクトリ**　配備処理は毎回空の `staging` 配下に必要なファイルだけを集める。`firebase/firebase.json` を基準に、相対配置を保ち、Hosting の公開先を `hosting/dist/`、Functions のソースを `functions/` に限定。PC 内で配信する `dist/` は含めない。Git の除外、Functions のアップロード除外、Hosting の公開範囲を個別に確認する。
3. **Functions の非機密設定**　配備時だけ `staging\<配備ごとの ID>\functions\.env.<projectId>` に `BOARD_REGION`、`BOARD_OWNER_UID`、`BOARD_PUSH_ENABLED`、`BOARD_V2_ENABLED`、`BOARD_HISTORY_ENABLED`、`BOARD_MANAGEMENT_ENABLED`、`BOARD_WEB_ORIGIN`、`BOARD_{INGEST,OWNER,DELIVERY,MAINTENANCE}_SERVICE_ACCOUNT` を生成する。リージョンは接続先から、Web オリジンは照合済みの認証ドメインと HTTPS から決める。改行や未知の項目を拒否。CLI に読み込ませたファイルはソースアーカイブと Hosting から除外する。リージョンと実行アカウントは配備時のパラメーターとして渡す。
4. **初期状態**　所有者 UID が空の間は全データ API を拒否し、配信も停止。最初にログインしたアカウントに自動付与しない。本人の UID 確認後に再配備する。配信は明示的な有効値と通知先の許可が両方そろったときだけ。実行アカウントが空のまま権限の広い既定アカウントで実配備しない。
5. **秘密**　[Admin SDK のデフォルト認証](https://firebase.google.com/docs/admin/setup)で Functions の実行権限を利用する。VAPID 秘密鍵を取り出さない。追加の秘密が必要になったときだけ [Secret Manager](https://firebase.google.com/docs/functions/config-env?hl=en) の `defineSecret` を使い、必要な関数だけに関連付ける。平文の環境ファイルやコマンド引数には書かない。終了・異常時に一時配備物を整理し、検証記録には設定値を転記しない。

## 公開リポジトリの確認

- **コミット可**　汎用コード、依存関係とロックファイル、プロジェクト固有値を含まない `firebase/firebase.json`、Rules、索引、架空の試験データ、ひな形、匿名の文書・試験結果。
- **コミット不可**　上の実ファイルすべて、実 ID・ドメイン・URL・アカウント、Web 構成、VAPID 公開鍵を含む実際の鍵、`.firebaserc`、`.env*` の実値、`.secret*`、認証ファイル、端末識別子、トークン、エミュレーター出力、実ログ、ビルド生成物、ソースマップ、実画面。ブラウザに公開する値も Git には残さない。
- 追加は対象ファイル単位。`git status --short`、`git diff --cached --name-status`、`git diff --cached --check` で範囲を確認し、ステージした内容、画像、生成物を公開前提で点検する。実値を含む可能性がある場合は値を出さず、検出箇所と件数だけを報告する。`.gitignore` は既追跡ファイルや別名の鍵には効かない。
- 誤って含めた場合は公開を止め、対象だけをステージから外して元の設定を保護する。すでに履歴に入った場合はそのまま push せず、公開範囲の確認と必要な失効・再発行を優先する。
