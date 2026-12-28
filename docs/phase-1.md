# 段階1　Git の走査と履歴

[実装計画](implementation-plan.md#phase-1) ｜ [保存と Git の設計](architecture.md) ｜ [概要](../README.md)

## 使い方

Windows の PowerShell で `npm ci --ignore-scripts` を実行してから使う。Git と Node.js 24 系で動作し、Claude Code や Codex の設定は不要。1回の呼び出しで設定内の全リポジトリを1回走査する。

リポジトリ外に JSON ファイルを作る。次の例では設定の隣にある架空の「日記」と「時計」を登録している。

```json
{
  "repositories": [
    {
      "path": "./日記",
      "name": "日記",
      "target": "develop",
      "parents": { "feature/search-ui": "feature/search" },
      "worktreeParents": { "wt_sample": "release" }
    },
    { "path": "./時計", "target": "main" }
  ]
}
```

- `path` は信頼するローカルリポジトリの絶対パスか、設定ファイルを基準とした相対パス。`name` は省略するとフォルダ名になる。追加ツリーも自動検出するため、同一の共通 Git ディレクトリは1回だけ指定する。
- 比較先は、走査結果の `worktreeId` を指定する `worktreeParents`、現在のブランチ名を指定する `parents`、リポジトリの `target` の順に選ぶ。`wt_sample` は架空のID。実際のIDは初回走査で発行する。
- 比較先は `refs/heads/` を除いたローカルブランチ名。未設定時は `candidates` に候補を出して判定を保留する。指定した参照がなければ `missing_ref`。`originHead` は手元の `origin/<比較先>` の値で、ローカルの比較先と区別する。fetch は行わない。

```powershell
npm run scan -- --config ..\board.json --db :memory:
npm run --silent scan -- --config ..\board.json --scan-id trial-01 --json
npm run scan -- --history --scan-id trial-01
npm run --silent scan -- --history --worktree wt_sample --json
```

1行目はその場だけの走査。2行目は保存を伴う走査。3行目は保存した結果、4行目は指定した作業場所の履歴を新しい順に読む。履歴の取得時は設定ファイルや対象 Git がなくてもよい。`--history` 単独は全走査を返す。JSON は走査時に1オブジェクト、履歴時に配列を返す。

| オプション | 動作 |
| --- | --- |
| `--db` | 既定は `%LOCALAPPDATA%\WorktreeBoard\board.sqlite`。別のファイルを選ぶ場合は走査と履歴で同じ場所を指定する。リポジトリ内の保存先は拒否 |
| `--scan-id` | 省略時は走査ごとに自動発行。同じID・同じ設定なら保存済みの結果をそのまま返す。同じIDと別の設定はエラー。新しい状態の取得や部分失敗の再確認には新しいIDを使う |
| `--timeout-ms` | Git 1コマンドごとの上限。既定10,000 ms、指定範囲は1〜120,000 ms |
| `--json` | 時刻は UTC、先端は完全なコミットID。通常表示はローカル時刻と先端の先頭12桁 |
| `--help` | 指定方法を表示 |

終了コード0は正常、2は一部取得不可、1は引数・設定・保存などの失敗。2では成功した観測も一緒に残る。`repositories[].issues` と `worktrees[].issues` を確認する。DB と出力にはローカルのパス・ブランチ名・コミットIDが含まれるため、実データをコミットしない。

## 取り込み判定

`integration.state` は先端どうしを比較した結果。未コミット変更、作業完了、検証の成否とは独立して扱う。

| 値 | 判定の根拠 |
| --- | --- |
| `same` | 両方の先端が同一 |
| `included` | 比較元が比較先の祖先。比較先の第一親をたどった初出が `firstIncluded`。その後の取り消しによる機能の有効性は判定しない |
| `mapped` | 旧IDが現在の先端と完全一致し、`mapped` が比較先と同一か祖先。旧履歴の独自件数・遅れは出さない |
| `candidate` | `tree` は同一ツリー、`patches` はマージを含まない独自コミットの全パッチが一致。いずれも候補にとどめる |
| `outside` | 先端が履歴外。`partial` はパッチの一部だけが一致。`merge` はマージを含むため全パッチ一致の判定を見送った |
| `pending` | 参照不在、初回コミット前、浅い履歴での否定、共通祖先不明、走査中の変化、取得失敗など。`reason` を参照 |

対応表を使う場合だけ、対象のリポジトリ設定に `mappings` を追加する。以下は架空の例。旧IDは重複不可で、両IDは40桁または64桁の小文字の完全な16進表記に限る。対応表を省略した次回の走査では、過去の対応を適用しない。過去の観測結果は履歴に残る。

```json
{
  "path": "./日記",
  "target": "develop",
  "mappings": [
    {
      "old": "1111111111111111111111111111111111111111",
      "mapped": "2222222222222222222222222222222222222222",
      "source": "履歴整理時に確認した対応表",
      "confirmedAt": "2026-12-29T00:00:00Z"
    }
  ]
}
```

## 作業場所と変更数

- `main` は管理元、`bare` は作業ファイルを持たない管理元、`detached` はブランチ未接続。`reachable` は detached HEAD がローカルのブランチまたはタグから到達可能かを示す。`locked` は所在や取り込み判定と併記する。
- `changes.tracked` は競合を含む追跡対象の変更件数。`staged` と `unstaged` には同じファイルが入る場合がある。`conflicts` は競合、`renamed` は改名、`untracked` は未追跡項目数で、ディレクトリを1件と数える。取得できない変更数は `null`。
- 実体パスで Git 共通ディレクトリ・管理ディレクトリを照合する。移動しても管理先が同じなら作業場所IDを維持する。管理ディレクトリのデバイス番号、ファイルID、作成時刻も比較し、同名再作成を識別できた場合は世代を分ける。実体情報まで再利用され、走査の間に入れ替わった場合は完全には検知できない。
- `presence` は `registered`（登録中）、`unavailable`（取得不可）、`missing`（所在要確認）、`ended`（登録終了）。一覧からの消失を30秒以上離れた2回の正常な走査で確認してから終了する。`prunable` や管理元の取得失敗だけでは終了しない。過去の場所は `lastSeen` とともに読み、最後の先端を現在の値と混同しない。
- Git は引数を分けて起動し、任意ロック、暗黙の取得、fsmonitor を抑止する。外部変換の設定やサブモジュールを安全に扱えない場合は詳細な変更数の取得を見合わせる。先端や参照が変化した場合は1回再走査し、それでも変化する項目は保留する。
- SQLite の初期スキーマは版1。ファイルでは WAL を使用する。走査結果と登録状態を1トランザクションで確定し、保存失敗時はロールバックする。別用途の DB や未対応の版は上書きしない。

## 2026年12月29日の確認結果

Windows、Git for Windows 2.47.0、Node.js 24.18.1、SQLite 3.53.1 で `npm run check` を実行。型検査と35件のテストが成功した。書き換えを含む試験には一時 Git だけを使用した。

| 対象 | 確認した内容 |
| --- | --- |
| [G1・G2](../test/git-history.test.ts) | main、develop、派生元の指定、通常マージの初出、取り消し、早送り、浅い履歴、squash、cherry-pick、部分反映、旧IDの一致と追加変更 |
| [G3・G4](../test/git-worktrees.test.ts) | 未追跡、改名、競合、初期化ロック、detached HEAD、bare、空白と日本語、ジャンクション、移動、消失、同名再作成、所在不明 |
| [G5](../test/git-safety.test.ts) | 走査中のコミットと再走査、管理元の切断を一時ディレクトリの移動で再現、タイムアウト、外部フィルター、ファイル・参照・index・設定の不変性 |
| [CLI と SQLite](../test/git-database.test.ts) | 通常表示、JSON、既存DBの保護、実際の時間切れ、再実行、再オープン、保存途中の異常と再試行、整合性 |

実プロジェクトへの登録、物理ドライブの取り外し、別ドライブ間の移動、長時間運用と100ツリーの性能試験は未実施。次は段階2で一覧、詳細、履歴の画面と読み取り API を接続する。
