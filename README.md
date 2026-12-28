# Worktree Board

Windows 上で複数の Git リポジトリを横断し、Claude Code と Codex の並行作業を見渡すためのローカル管理画面です。機能名から作業場所を見つけ、誰が何を待っているか、どの変更が取り込み先に入ったかを確認します。

**段階1の Git 走査と SQLite 保存まで実装しました。** 設定で指定したリポジトリを手動で走査し、取り込みの根拠と未コミット変更を CLI で確認できます。常駐監視と GUI への接続はこれからです。下の画面案は架空のデータだけで動きます。

[画面案を開く](docs/preview.html) ｜ [仕様](docs/specification.md) ｜ [自動更新の設計](docs/automation.md) ｜ [データとGitの設計](docs/architecture.md) ｜ [実装計画](docs/implementation-plan.md)

![作業一覧と、選んだ機能の次の作業・変更・活動履歴を並べた画面案](docs/preview.png)

## 画面案の見方

`docs/preview.html` をブラウザで直接開きます。インストールやサーバー起動は不要です。

1. 「要確認」で、取り込み後の追加変更や判断が必要な作業を探します。
2. 行を選び、右側で次の作業、検証範囲、取り込み判定の根拠を見ます。
3. 「更新を再生」で Claude の作業を Codex が引き継ぐ例を追います。「履歴」で片付けた後の記録も確認できます。

## 最初に実現すること

- 登録したリポジトリから Git の追加ワークツリーを発見し、比較先とローカル変更を継続して確認する。
- 各エージェントのフックで稼働を自動記録し、作業の節目には共通ツール経由で機能名、段階、検証、残作業を受け取る。
- 作業の完了、コミットの取り込み、ワークツリーの片付けを独立して扱う。削除後も機能名やブランチから経緯をたどれるようにする。

## 段階1の Git 走査

Windows の PowerShell で Node.js 24.12 以上の 24 系と Git を使います。Git の走査と自動テストに Claude Code や Codex は不要です。

```powershell
npm ci --ignore-scripts
npm run check
```

リポジトリ外に設定ファイルを用意します。次は架空の例です。`path` は設定ファイルからの相対パスか絶対パス、`target` は比較するローカルブランチです。

```json
{
  "repositories": [
    { "path": "../サンプル", "target": "develop", "parents": { "feature/child": "feature/parent" } }
  ]
}
```

```powershell
npm run scan -- --config ..\board.json
npm run --silent scan -- --history --json
```

走査ごとにローカルの SQLite に結果を保存します。保存せずに試す場合は `--db :memory:` を付けます。履歴にはパスとブランチ名が含まれるので、実際の出力や DB は共有・コミットしないでください。

[設定、旧ID対応表、判定の読み方と検証結果](docs/phase-1.md)

## 段階0の接続試験

両製品の CLI で、フック受信、追加指示、stdio MCP の試験報告を確認しました。モデルの応答はローカルで固定しています。デスクトップ版と実モデルの挙動は未確認です。

次のコマンドは、指定した製品のインストール済み CLI を使います。通常の作業場所と追加ワークツリー、試験用の設定を一時領域に作り、試験後に片付けます。普段の設定や他プロジェクトには導入しません。

```powershell
npm run probe -- claude all
npm run probe -- codex all
```

[試験の条件・結果・再現方法](docs/phase-0.md) ｜ [段階0の合格条件](docs/implementation-plan.md#phase-0)
