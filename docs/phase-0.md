# 段階0　接続試験の記録

[実装計画](implementation-plan.md#phase-0) ｜ [連携仕様](automation.md) ｜ [概要](../README.md)

## 2026年12月29日　Windows での判定

**両製品で、少なくとも1つのローカル環境からフック受信、追加指示、試験報告までを再現した。** インストール済み CLI と stdio MCP は実際に起動した。モデルの応答はループバック上の試験サーバーで固定した。デスクトップでの受信と実モデルが自発的に報告するかは未確認。

| 環境 | フック受信 | 追加指示 | stdio MCP | 条件 |
| --- | --- | --- | --- | --- |
| Claude Code CLI 2.1.285 | 確認 | 確認 | 往復 | `-p`、一時ユーザー設定、PowerShell フック |
| Claude デスクトップ 20.3155.2 のローカル作業 | 未確認 | 未確認 | 未確認 | 実行ファイルの版のみ確認 |
| Codex CLI 0.159.2 | 確認 | 確認 | 往復 | `exec --ephemeral`、一時ホーム、信頼済みの試験フック |
| Codex デスクトップ 26.1218.6710.0 のローカル作業 | 未確認 | 未確認 | 未確認 | Windows のパッケージ版のみ確認 |

デスクトップは普段の設定やセッションから隔離した試験環境を確保していない。CLI 同梱の `app-server` での実測は CLI 側の補足として扱う。クラウド制御、対話画面の承認操作、普段のユーザーフックとの併用も未確認。製品全体を非対応と判定した項目はない。

## 再現方法

Windows、Git for Windows 2.47.0、Node.js 24.18.1、npm 11.16.0 で確認した。PowerShell でリポジトリのルートから実行する。試験用に Git Bash と PowerShell を使う。API キーやモデルへのログインは不要。

```powershell
npm ci --ignore-scripts
npm run check
Get-Content -Raw -Encoding utf8 test/fixtures/report.json | npm run --silent report
npm run probe -- claude all
npm run probe -- codex all
```

- `check` は TypeScript の型検査と両 CLI に依存しない契約テスト。通常の Windows で14件すべて成功。リンク作成を拒否する環境ではジャンクションの1件だけをスキップする。
- `report` は標準入力の JSON 1件を検査する診断用 CLI。成功時は「試験報告を確認」と終了コード0、失敗時は「入力不備」と1を返す。保存や版の更新は行わない。
- `probe` は製品ごとに次の表の6ケースを実行する。`all` を省くと `normal` だけを実行する。個別指定は例として `npm run probe -- codex untrusted`。CLI を自動検出できなければ `WTB_CLAUDE_BIN` または `WTB_CODEX_BIN` に信頼できる実行ファイルの絶対パスを指定する。
- 1ケースにつき JSON 1行を出力する。`status` が診断、`missing` が期待と異なった項目。`context` は追加指示がモデルへの入力に含まれたこと、`mcp` は報告が届いたこと、`result` はその応答が CLI 経由で戻ったこと、`peer` は比較用フックの実行を示す。意図した拒否や停止を含め、期待どおりなら終了コード0。1件でも異なれば1。
- 入れ子のサンドボックスでは Git Bash の起動や Codex のシェル実行が失敗した。通常の Windows 上で再試験し、Codex 自身は `workspace-write` と非昇格サンドボックスで実行した。

## 固定シナリオの結果

| 指定 | Claude Code | Codex |
| --- | --- | --- |
| `normal` | 追加ツリーの配下で書き込み、存在しないファイルの読み取り失敗、報告、応答終了を確認 | 同じ条件で書き込み、シェルの終了コード7、報告、応答終了を確認 |
| `denied` | 通常ツリーで `dontAsk` により報告を拒否。応答は終了。`PermissionRequest` は未受信 | 通常ツリーで報告の許可を与えず拒否。`PermissionRequest` を受信し応答終了 |
| `untrusted` | 対象外 | 新規フックだけ信頼待ちにした。比較用フックは動き、追加指示・報告は届かず応答終了 |
| `unsupported` | MCP 未登録を再現。追加指示は到達し応答終了 | 同左 |
| `stopped` | 保存先をなくし、観測と追加指示を停止。比較用フックと応答は継続 | 同左 |
| `interrupt` | `stream-json` の中断要求が受理され、同じセッションの次の依頼から報告に成功。`Interrupt` は未受信 | 同梱 `app-server` の `turn/interrupt` で `Interrupt` を受信。同じスレッドの次のターンで通常ツリーに切り替え、移動先の通知と報告を確認 |
| `move` | 追加ツリーから通常ツリーへシェル内で移動。`pwd` は移動先、以後の通知の `cwd` は元の追加ツリー。`CwdChanged` は未受信 | 作業場所の変更は `interrupt` で試験 |

中断の再開はプロセスを閉じず同じ会話内で続行した。終了後に保存した会話を読み戻す再開は未確認。`unsupported` はツールが提供されない条件の試験で、製品の対応可否は判定しない。MCP の保存先停止は別の契約テストで「送信失敗」を確認した。

### 受信できた通知

両製品で `cwd` と `session_id` があった。`events` には一時ツリーの区別、許可した通知名、存在したキー名と処理時間だけを出す。次表の項目はキーの存在を示し、値の妥当性は保証しない。

| 通知 | 共通の追加キー | 製品差 |
| --- | --- | --- |
| `SessionStart` | `source` | 両方で受信 |
| `UserPromptSubmit` | `prompt` | Codex は `turn_id` あり。Claude はなし |
| `PostToolUse` | `tool_name`、`tool_use_id` | Codex は `turn_id` あり。終了コード7でも同じ通知 |
| `PostToolUseFailure` | — | Claude の読み取り失敗で `tool_name`、`tool_use_id` を確認 |
| `PermissionRequest` | — | Codex の報告拒否時に `turn_id`、`tool_name` を確認 |
| `Interrupt` | — | Codex の中断で `turn_id` を確認 |
| `Stop` | `stop_hook_active` | Codex は `turn_id` あり。Claude はなし |
| `SessionEnd` | — | 両方で受信 |

`normal` 各1回、各7通知の `elapsedMs` は Claude 2.43〜4.33 ms、Codex 2.62〜3.90 ms。観測処理の開始から標準入力の検査・場所の照合・キー抽出までを測定した。プロセス起動、ファイル書き込み、画面反映は含まない。性能試験 P1 は未実施。

[Claude Code の仕様](https://code.claude.com/docs/en/hooks)にある中断・移動も今回の起動方法では受信を前提にできない。[Codex の仕様](https://learn.chatgpt.com/docs/hooks)にある `PreModelRequest` と `PostModelRequest` は、この環境の `app-server generate-ts --experimental` で出力した `HookEventName` に含まれず、登録していない。フックの信頼と [MCP ツールの許可](https://learn.chatgpt.com/docs/config-file/config-reference)は別々に確認する。

## 何を試験しているか

1. [一時環境](../src/probe/lab.ts)で通常ツリーと同じ先端を指す追加ツリーを作成。日本語と空白を含む。子プロセスには実行に必要な環境変数だけを渡し、ホーム、Git 設定、`CLAUDE_CONFIG_DIR`、`CODEX_HOME`、保存先を分離する。既存設定のコピーや変更はしない。
2. [試験用設定](../src/probe/clients.ts)では比較用の既存フックを同じ通知に併設する。Codex は `hooks/list` の設定元とコマンドを照合し、自作した定義に限り一時ホーム内で信頼状態を設定して再照合する。試験報告だけを許可し、信頼・承認の一括解除は行わない。
3. [観測コマンド](../src/probe/hook.ts)は標準入力を最大1 MiBまでメモリ内で解析する。対象外、別の Git、未知の通知、壊れた入力は捨てる。処理できなくても何も指示せず正常終了する。`UserPromptSubmit` の追加指示にだけ試験用の新しい `turnRef` を入れる。
4. [固定応答](../src/probe/endpoint.ts)は `127.0.0.1` の一時ポートで動く。モデルへの入力に試験用の参照が届き、ツールも提示された場合に、CLI に `board_report` の呼び出しを返す。中断した回の参照は再利用しない。受信側の記録と CLI から返る結果の両方を確認する。
5. [報告コマンド](../src/probe/report.ts)は stdio MCP と CLI で同じ[入力契約](../src/contracts.ts)を使う。試験用 MCP は受信の印だけを残す。観測側は会話、フック生入力、セッションID、パス、報告本文、ツール引数・出力をログに書かない。試験ごとに作成した一時領域は終了時に削除する。

[Claude 入力例](../test/fixtures/claude.json)、[Codex 入力例](../test/fixtures/codex.json)、[共通イベント](../test/fixtures/event.json)、[報告](../test/fixtures/report.json)はすべて架空のサンプル。テストで `cwd` を一時ツリーに差し替える。

## 次の作業

- 段階1は `repo_` と `wt_` の独立したIDで開始できる。試験用のツリー名や固定IDを監視対象に流用しない。実際の先端照合、世代管理、DB 保存は段階1以降で扱う。
- 段階3は `PostToolUse` を活動としてのみ扱い、`Stop` から完了や検証成功を決めない。ターンIDがない場合の連番管理と、実際の作業先が異なる場合の明示指定を維持する。
- デスクトップは製品ごとに隔離したローカル作業を用意できた時点で、設定元、信頼待ち・拒否の表示、フォルダ変更、追加指示、報告を改めて確認する。実モデルでの報告の有無、実際の既存設定への導入と解除は別途記録する。
