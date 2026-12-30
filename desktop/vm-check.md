# Windows の試験版で自動更新を確認する

ネットワークを切った新しい Windows 11 x64 の使い捨て VM で、Git for Windows と標準ユーザーを用意する。W4 以前の試験とは別の状態から開始する。実際のユーザー設定や DB を持ち込まない。Windows の発行元署名は付いていない。警告や保護機能がある場合は無効にせず、そこで中止する。

## 初回版を入れる

1. 提供元で控えた ZIP の SHA-256 と一致することを確認し、VM 内の空のフォルダーにすべて展開する。PowerShell で展開先を開く。
2. `.\verify.exe 0.0.1 check` の直後に `$LASTEXITCODE` を確認する。0 以外なら中止する。この検査は同じビルドの一時鍵による署名を確認する。
3. `0.0.1\BoardProbe-x64.exe` を開く。保存先が試験用であることを確認して許可する。ログオンでの確認も行う場合は自動起動を有効にする。架空のサイトを開くためブラウザの接続には失敗する。実アカウントでログインしない。
4. トレイに常駐したら、導入先の `active-version.txt` が `0.0.1` であることを確認する。配布先に接続できない旨の表示は、次の試験ファイルを置くまで想定内。

## 更新する

展開先で以下を実行する。初回導入前にコピーすると既存ファイルの保護で導入が止まる。

```powershell
$root = Join-Path $env:LOCALAPPDATA 'Worktree Board W1'
Get-Content -LiteralPath "$root\active-version.txt"
Copy-Item -LiteralPath .\offline-test -Destination "$root\offline-test" -Recurse
```

- トレイの「更新を確認」を選ぶ。自動起動を試す場合は、代わりにサインアウトし再度サインインする。更新ファイルを直接起動しない。
- 試験版が固定のフォルダーから更新情報と本体を読み、署名、製品、版、配布先を調べる。インストーラーの終了後、新版の起動検査が終わるまで待つ。編集や送信などで保留中は、その原因を解消してから待つ。
- 次の確認で順に `0.0.2`、`confirmed` と新旧の版番号、版別フォルダー2件、更新前の控えを確認する。再度「更新を確認」を選んでも再適用されず、控えが増えないことを確認する。再ログオン後も同じ版で常駐することを確認する。

```powershell
$root = Join-Path $env:LOCALAPPDATA 'Worktree Board W1'
Get-Content -LiteralPath "$root\active-version.txt"
Get-Content -LiteralPath "$root\update.json" -Raw | ConvertFrom-Json | Select-Object phase,old,new
Get-ChildItem -LiteralPath "$root\versions" -Directory -Name
Get-ChildItem -LiteralPath "$env:LOCALAPPDATA\WorktreeBoard" -Directory -Filter 'before-update-*' | Measure-Object
```

## 解除と記録

連携先の製品を閉じ、トレイで「終了」を選んでから導入先の `Uninstall.exe` を開く。再ログオンして常駐しないことを確認する。試験用の `offline-test` と DB・設定・控えは残る。確認後は VM を破棄する。

失敗時は版と段階、トレイに表示された案内、再ログオンの前後だけを控える。更新記録や版の指定を手で書き換えない。別のビルドのファイルを混ぜない。実際の HTTPS、認証、ブラウザの自動再接続や鍵交代はこの手順の対象外。
