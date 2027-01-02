param([Parameter(Mandatory=$true)][string]$Directory, [Parameter(Mandatory=$true)][string]$Sample)
$ErrorActionPreference = "Stop"
$ErrorView = "NormalView"
$name = if (Test-Path -LiteralPath (Join-Path $Directory 'board-host-test.exe')) { 'board-host-test' } else { 'worktree-board' }
$exe = Join-Path $Directory "$name.exe"
if (Get-Process -Name $name -ErrorAction SilentlyContinue) { throw 'Windows 版の起動中は試験できません。' }
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes
# tray-icon の右クリック通知を試験で起動したプロセスのウィンドウだけに送る。
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class BoardTray {
    [DllImport("user32.dll", CharSet=CharSet.Unicode)]
    static extern IntPtr FindWindowEx(IntPtr parent, IntPtr after, string cls, string title);
    [DllImport("user32.dll")]
    static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
    [DllImport("user32.dll")]
    static extern bool PostMessage(IntPtr hwnd, uint msg, IntPtr wparam, IntPtr lparam);
    public static IntPtr Find(uint pid, string cls) {
        IntPtr hwnd = IntPtr.Zero;
        while ((hwnd = FindWindowEx(IntPtr.Zero, hwnd, cls, null)) != IntPtr.Zero) {
            uint owner;
            GetWindowThreadProcessId(hwnd, out owner);
            if (owner == pid) return hwnd;
        }
        return IntPtr.Zero;
    }
    public static bool Open(uint pid) {
        var hwnd = Find(pid, "tray_icon_app");
        return hwnd != IntPtr.Zero && PostMessage(hwnd, 6002, IntPtr.Zero, (IntPtr)0x205);
    }
}
'@

function Wait-BoardCondition([scriptblock]$Check, [string]$ErrorText) {
    $timeout = [Diagnostics.Stopwatch]::StartNew()
    do {
        if (& $Check) { return }
        Start-Sleep -Milliseconds 150
    } while ($timeout.Elapsed.TotalSeconds -lt 12)
    throw $ErrorText
}
function Find-BoardWorker {
    Get-Process -Name board-node -ErrorAction SilentlyContinue | Where-Object {
        $_.Path -eq (Join-Path $Directory 'runtime\board-node.exe')
    }
}
function Find-BoardWindow {
    $pidCondition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ProcessIdProperty, $app.Id)
    $titleCondition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, 'Worktree Board')
    $filter = [Windows.Automation.AndCondition]::new($pidCondition, $titleCondition)
    return [Windows.Automation.AutomationElement]::RootElement.FindFirst([Windows.Automation.TreeScope]::Children, $filter)
}
function Test-BoardText([string]$Text) {
    $window = Find-BoardWindow
    if (!$window) { return $false }
    if ($Text -eq 'probe') {
        $buttons = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
        return @($window.FindAll([Windows.Automation.TreeScope]::Descendants, $buttons) | Where-Object { $_.Current.Name -match '\bprobe\b' }).Count -gt 0
    }
    $condition = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Text)
    return $null -ne $window.FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
}
function Invoke-BoardButton([string]$Text) {
    $match = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, $Text)
    $button = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
    $condition = [Windows.Automation.AndCondition]::new($match, $button)
    $element = (Find-BoardWindow).FindFirst([Windows.Automation.TreeScope]::Descendants, $condition)
    if (!$element) { throw "ボタンがありません $Text" }
    $pattern = $null
    if ($element.TryGetCurrentPattern([Windows.Automation.InvokePattern]::Pattern, [ref]$pattern)) { $pattern.Invoke() }
    elseif ($element.TryGetCurrentPattern([Windows.Automation.TogglePattern]::Pattern, [ref]$pattern)) { $pattern.Toggle() }
    else { throw "操作できないボタンです $Text" }
}
function Get-BoardPicker {
    $handle = [BoardTray]::Find($app.Id, '#32770')
    if ($handle -ne [IntPtr]::Zero) { return [Windows.Automation.AutomationElement]::FromHandle($handle) }
}
function Invoke-BoardQuit {
    # 最大化・最小化の直後はフォーカスの移動でメニューが閉じることがある。
    for ($i = 0; $i -lt 3; $i++) {
        if (![BoardTray]::Open($app.Id)) { throw 'トレイのメニューを開けません' }
        Start-Sleep -Milliseconds 450
        if ([BoardTray]::Find($app.Id, '#32768') -ne [IntPtr]::Zero) { break }
    }
    if ($i -eq 3) { throw 'メニューがありません' }
    $menu = [Windows.Automation.AutomationElement]::FromHandle([BoardTray]::Find($app.Id, '#32768'))
    $match = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, '終了')
    $quit = $menu.FindFirst([Windows.Automation.TreeScope]::Descendants, $match)
    $quit.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
}
function Dismiss-BoardConfirmation([string]$Expected) {
    Wait-BoardCondition { Get-BoardPicker } 'Windows の確認が開きません'
    $box = Get-BoardPicker
    if ($box.Current.Name -ne 'Worktree Board の確認') { throw '試験対象の確認画面がありません' }
    Wait-BoardCondition {
        $box.FindAll($scope, [Windows.Automation.Condition]::TrueCondition) |
            Where-Object { $_.Current.Name.Contains($Expected) }
    } "確認内容が異なります $Expected"
    $no = $box.FindFirst($scope, [Windows.Automation.PropertyCondition]::new($id, '7'))
    $no.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    Wait-BoardCondition { !(Get-BoardPicker) } '確認を取り消せません'
}
function Open-BoardRemoval {
    Wait-BoardCondition { Test-BoardText 'ワークツリーを削除' } '個別削除の入口がありません'
    Invoke-BoardButton 'ワークツリーを削除'
    Wait-BoardCondition { Test-BoardText '1件を削除する' } '削除内容が表示されません'
    $checks = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::CheckBox)
    $ack = (Find-BoardWindow).FindAll($scope, $checks) | Where-Object { $_.Current.Name -match '注意事項がある' } | Select-Object -First 1
    $ack.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Toggle()
    Wait-BoardCondition {
        $match = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, '1件を削除する')
        (Find-BoardWindow).FindFirst($scope, $match).Current.IsEnabled
    } '注意事項への同意が反映されません'
    Invoke-BoardButton '1件を削除する'
}
function Confirm-BoardSampleRemoval {
    # 今回作った試験領域の追加ツリー 1 件に限定。通常版では肯定しない。
    $lab = (Resolve-Path -LiteralPath $PWD).ProviderPath
    $linked = Join-Path $lab '追加 作業'
    if ($name -ne 'board-host-test' -or (Split-Path -Leaf $lab) -notmatch '^wtb-[\w-]{6}$' -or
        $Directory -ne (Join-Path $lab 'data\Worktree Board') -or $Sample -ne (Join-Path $lab '通常 作業') -or
        !(Test-Path -LiteralPath (Join-Path $lab '.board-probe') -PathType Leaf) -or
        !(Test-Path -LiteralPath (Join-Path $linked '.git') -PathType Leaf) -or (Get-Item -LiteralPath $linked).LinkType) {
        throw '一時 Git を確認できません'
    }
    Wait-BoardCondition { Get-BoardPicker } '再確認が開きません'
    $box = Get-BoardPicker
    if ($box.Current.Name -ne 'Worktree Board の確認') { throw '試験対象の確認画面がありません' }
    $text = $box.FindAll($scope, [Windows.Automation.Condition]::TrueCondition) | ForEach-Object { $_.Current.Name }
    $lines = $text -split '\r?\n'
    if ($lines -notcontains '作業フォルダ 1 件を削除しますか？' -or $lines -notcontains $linked -or
        $lines -notcontains '同時に削除するローカルブランチ 0 件') { throw '一時 Git の対象と件数が一致しません' }
    $yes = $box.FindFirst($scope, [Windows.Automation.PropertyCondition]::new($id, '6'))
    $yes.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    Wait-BoardCondition { Test-BoardText '削除結果を見る' } '一覧に削除通知がありません'
    Invoke-BoardButton '削除結果を見る'
    Wait-BoardCondition { Test-BoardText '作業フォルダを削除しました。' } '一時 Git の削除結果を確認できません'
}
function Measure-BoardUsage([string]$Label) {
    $processes = @($app, (Find-BoardWorker))
    $before = ($processes | Measure-Object CPU -Sum).Sum
    Start-Sleep -Seconds 2
    foreach ($item in $processes) { $item.Refresh() }
    $ram = [Math]::Round(($processes | Measure-Object WorkingSet64 -Sum).Sum / 1MB, 1)
    $cpu = [Math]::Round((($processes | Measure-Object CPU -Sum).Sum - $before) * 1000, 1)
    Write-Output "$Label 本体と監視の合計 $ram MiB、2秒間の CPU $cpu ms"
}

$clock = [Diagnostics.Stopwatch]::StartNew()
$app = Start-Process -FilePath $exe -ArgumentList '--tray' -PassThru -WindowStyle Hidden
try {
    Wait-BoardCondition {
        if ($app.HasExited) { throw "起動失敗 $($app.ExitCode)" }
        Test-Path (Join-Path $env:LOCALAPPDATA 'net.worktree-board.desktop\board.sqlite.hooks\registry.json')
    } '初期化失敗'
    Write-Output "受信箱の準備 $($clock.ElapsedMilliseconds) ms"
    $app.Refresh()
    if ((Find-BoardWindow) -or @(Find-BoardWorker).Count -ne 1) { throw 'トレイ起動失敗' }
    $second = Start-Process -FilePath $exe -ArgumentList '--ignored' -PassThru -WindowStyle Hidden
    if (!$second.WaitForExit(8000)) { throw '二重起動' }
    Wait-BoardCondition { Test-BoardText '監視中' } 'WebView2 で監視状態を確認できません'
    Wait-BoardCondition { Test-BoardText 'probe' } '一時 Git の作業場所が表示されません'
    if ($name -eq 'board-host-test') {
        $outside = Join-Path $PWD '登録外の試作'
        $node = Join-Path $Directory 'runtime\board-node.exe'
        $helper = Join-Path $Directory 'runtime\helper.mjs'
        $notice = @{ session_id = 'outside'; cwd = $outside; hook_event_name = 'UserPromptSubmit' }
        $guide = $notice | ConvertTo-Json -Compress | & $node $helper hook claude
        if ($LASTEXITCODE -ne 0 -or $guide) { throw '登録外の開始通知に失敗しました' }
        Wait-BoardCondition { (Test-BoardText '登録外 1') -or (Test-BoardText '登録外1') } '登録外の件数が更新されません'
        if (Test-BoardText '登録外 1') { Invoke-BoardButton '登録外 1' } else { Invoke-BoardButton '登録外1' }
        Wait-BoardCondition { Test-BoardText '登録外の試作' } '登録外の作業が表示されません'
        Invoke-BoardButton 'プロジェクトに登録'
        Wait-BoardCondition {
            $value = [Windows.Automation.PropertyCondition]::new([Windows.Automation.ValuePattern]::ValueProperty, $outside)
            (Find-BoardWindow).FindFirst([Windows.Automation.TreeScope]::Descendants, $value)
        } '登録外の Git ルートが自動入力されません'
        Invoke-BoardButton '登録を閉じる'
        Wait-BoardCondition { !(Test-BoardText '登録を閉じる') } '登録をキャンセルできません'
        Invoke-BoardButton 'ワークツリー'
        Wait-BoardCondition { Test-BoardText 'probe' } '登録済みの一覧に戻れません'
        Write-Output '登録外の Claude Code の通知を表示し、Git ルートの自動入力を確認'
    }
    $transform = (Find-BoardWindow).GetCurrentPattern([Windows.Automation.TransformPattern]::Pattern)
    $transform.Resize(971, 662)
    $transform.Move(42, 55)
    $normal = (Find-BoardWindow).Current.BoundingRectangle
    if ($normal.Width -ne 971 -or $normal.Height -ne 662) { throw 'ウィンドウのサイズ変更に失敗しました' }
    Invoke-BoardButton 'プロジェクトを追加'
    Wait-BoardCondition { Test-BoardText 'フォルダを選択' } '登録画面がありません'
    Invoke-BoardButton 'フォルダを選択'
    Wait-BoardCondition { Get-BoardPicker } 'フォルダ選択が開きません'
    (Get-BoardPicker).GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern).Close()
    Wait-BoardCondition { Test-BoardText 'フォルダを選択' } 'キャンセルできません'
    Invoke-BoardButton 'フォルダを選択'
    Wait-BoardCondition { Get-BoardPicker } 'フォルダ選択が再度開きません'
    $picker = Get-BoardPicker
    $id = [Windows.Automation.AutomationElement]::AutomationIdProperty
    $scope = [Windows.Automation.TreeScope]::Descendants
    $fieldId = [Windows.Automation.PropertyCondition]::new($id, '1152')
    Wait-BoardCondition { $picker.FindFirst($scope, $fieldId) } 'フォルダ欄がありません'
    $inputField = $picker.FindFirst($scope, $fieldId)
    $inputField.GetCurrentPattern([Windows.Automation.ValuePattern]::Pattern).SetValue($Sample)
    $confirm = $picker.FindFirst($scope, [Windows.Automation.PropertyCondition]::new($id, '1'))
    if (!$confirm) { throw 'フォルダ決定ボタンがありません' }
    $confirm.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    Wait-BoardCondition {
        $value = [Windows.Automation.PropertyCondition]::new([Windows.Automation.ValuePattern]::ValueProperty, $Sample)
        (Find-BoardWindow).FindFirst($scope, $value)
    } '選択されたパスが登録画面に反映されません'
    Invoke-BoardButton '登録を閉じる'
    Wait-BoardCondition { !(Test-BoardText '登録を閉じる') } '下書きを残した登録画面が閉じません'
    Write-Output 'T04 フォルダの選択とキャンセル、下書きへの反映を確認'
    Invoke-BoardQuit
    Dismiss-BoardConfirmation '未保存の入力'
    Wait-BoardCondition { Test-BoardText '監視中' } '終了を取り消せません'
    Write-Output 'T07 下書きが残る状態で終了を取り消し'
    Measure-BoardUsage '表示中'
    (Find-BoardWindow).GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern).Close()
    Wait-BoardCondition { !(Find-BoardWindow) } 'トレイに戻りません'
    if ($app.HasExited -or @(Find-BoardWorker).Count -ne 1) { throw '非表示中の監視停止' }
    Measure-BoardUsage 'トレイ'
    $node = Join-Path $Directory 'runtime\board-node.exe'
    $helper = Join-Path $Directory 'runtime\helper.mjs'
    $eventData = @{ session_id = "sample"; turn_id = "tray"; cwd = $Sample; hook_event_name = "UserPromptSubmit" }
    $guide = $eventData | ConvertTo-Json -Compress | & $node $helper hook codex
    if ($LASTEXITCODE -ne 0 -or $guide -notmatch 'turnRef=turn_') { throw '閉じている間に受信できません' }
    $inbox = Join-Path $env:LOCALAPPDATA 'net.worktree-board.desktop\board.sqlite.hooks\inbox'
    Wait-BoardCondition { @(Get-ChildItem -LiteralPath $inbox -Filter '*.ready').Count -eq 0 } '通知が未処理です'
    $worker = Find-BoardWorker
    $worker.Kill()
    Wait-BoardCondition { $worker.HasExited -and @(Find-BoardWorker).Count -eq 1 } '監視の復帰失敗'
    $replacement = Find-BoardWorker
    $third = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden
    if (!$third.WaitForExit(8000)) { throw '再表示失敗' }
    Wait-BoardCondition { (Test-BoardText '監視中') -and (Test-BoardText 'probe') } '監視の復帰後に表示されません'
    Wait-BoardCondition { Test-BoardText '処理中' } 'トレイ中の稼働通知が復帰後に表示されません'
    Write-Output 'T05 トレイで受けた稼働を監視の再起動後に表示'
    Invoke-BoardButton '連携診断'
    Wait-BoardCondition { Test-BoardText '診断を閉じる' } '連携診断を開けません'
    Invoke-BoardButton '診断を閉じる'
    Wait-BoardCondition { Test-BoardText 'プロジェクト設定' } '設定に戻れません'
    Invoke-BoardButton 'プロジェクト設定'
    Wait-BoardCondition { Test-BoardText '連携' } '連携タブがありません'
    Invoke-BoardButton '連携'
    Wait-BoardCondition { Test-BoardText '設定を確認' } '設定の差分を表示できません'
    Invoke-BoardButton '設定を確認'
    Wait-BoardCondition { Test-BoardText '確認した項目を追加' } '配布版のフックを確認できません'
    if (Test-Path -LiteralPath (Join-Path $env:CODEX_HOME 'hooks.json')) { throw '確認だけで設定が作成されました' }
    if ($name -eq 'board-host-test') {
        $lab = Split-Path -Parent $Sample
        if (!(Test-Path -LiteralPath (Join-Path $lab '.board-probe')) -or
            $env:CODEX_HOME -ne (Join-Path $lab 'home\.codex') -or
            $env:CLAUDE_CONFIG_DIR -ne (Join-Path $lab 'home\.claude')) { throw '試験用の設定先を確認できません' }
        $settings = Join-Path $env:CLAUDE_CONFIG_DIR 'settings.json'
        [IO.File]::WriteAllText($settings, '{"other":"sample"}')
        $reader = [IO.File]::Open($settings, 'Open', 'Read', ([IO.FileShare]::ReadWrite -bor [IO.FileShare]::Delete))
        try {
            Invoke-BoardButton '再確認'
            Wait-BoardCondition { Test-BoardText 'すべて接続する' } '新しい設定を確認できません'
            Invoke-BoardButton 'すべて接続する'
            Wait-BoardCondition { Test-BoardText '連携設定を保存しました。' } '一括接続を完了できません'
        } finally { $reader.Dispose() }
        if ((Get-Content -LiteralPath $settings -Raw | ConvertFrom-Json).other -ne 'sample') { throw '既存の設定が失われました' }
        foreach ($file in @('home\.codex\hooks.json','home\.codex\config.toml','home\.claude\settings.json','home\.claude\.claude.json')) {
            if ((Get-Content -Raw -LiteralPath (Join-Path $lab $file)) -notmatch 'helper\.mjs') { throw '一括接続の設定に不足があります' }
        }
        Write-Output 'T05 一括接続で両製品のフックと MCP を一時設定に登録'
        $toggleName = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, '起動時にインストール先の変更を反映する')
        $toggle = (Find-BoardWindow).FindFirst($scope, $toggleName)
        $toggle.GetCurrentPattern([Windows.Automation.TogglePattern]::Pattern).Toggle()
        $preference = Join-Path $env:LOCALAPPDATA 'net.worktree-board.desktop\board.sqlite.auto-relocate'
        Wait-BoardCondition { Test-Path -LiteralPath $preference } '起動時の更新を有効にできません'
        $hooks = Join-Path $env:CODEX_HOME 'hooks.json'
        $current = [IO.File]::ReadAllText($hooks)
        $old = $current.Replace('/Worktree Board/runtime/', '/旧フォルダ/runtime/')
        if ($old -eq $current) { throw '移動前の設定を用意できません' }
        [IO.File]::WriteAllText($hooks, $old)
    }
    Invoke-BoardButton '設定を閉じる'
    Write-Output 'T05 連携診断と一時設定の差分表示を確認'
    foreach ($delay in @(4, 8)) {
        $replacement.Kill()
        $timer = [Diagnostics.Stopwatch]::StartNew()
        Wait-BoardCondition { $replacement.HasExited -and @(Find-BoardWorker).Count -eq 1 } '監視が再起動しません'
        if ($timer.Elapsed.TotalSeconds -lt ($delay - 0.1)) { throw '再起動が早すぎます' }
        Wait-BoardCondition { Test-BoardText '監視中' } '監視が戻りません'
        if ($name -eq 'board-host-test' -and $delay -eq 4) {
            Wait-BoardCondition { [IO.File]::ReadAllText($hooks) -eq $current } '移動後の連携先に更新できません'
            Wait-BoardCondition { Test-BoardText '連携設定を開く' } '更新結果の案内がありません'
            Write-Output 'T05 監視の再起動時に旧フォルダのフックを更新して通知'
        }
        $replacement = Find-BoardWorker
    }
    $replacement.Kill()
    Wait-BoardCondition { Test-BoardText '監視停止' } '自動再起動が停止しません'
    $retryName = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::NameProperty, '再試行')
    $retry = (Find-BoardWindow).FindFirst([Windows.Automation.TreeScope]::Descendants, $retryName)
    $retry.GetCurrentPattern([Windows.Automation.InvokePattern]::Pattern).Invoke()
    Wait-BoardCondition { (Test-BoardText '監視中') -and (Test-BoardText 'probe') } '手動の再試行に失敗しました'
    $replacement = Find-BoardWorker
    $app.Kill()
    if (!$replacement.WaitForExit(5000)) { throw '子が残留' }
    if (!$app.WaitForExit(5000)) { throw '親が残留' }
    $app = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden
    Wait-BoardCondition { (Test-BoardText '監視中') -and (Test-BoardText 'probe') } '親の再起動失敗'
    if ((Find-BoardWindow).Current.BoundingRectangle -ne $normal) { throw '再起動で位置またはサイズが変わりました' }
    Write-Output 'T04 位置とサイズをトレイ格納・再起動後に復元'
    # 再起動後に選び直して「いいえ」を確認。隔離ビルドではその後にもう一度確認する。
    $buttons = [Windows.Automation.PropertyCondition]::new([Windows.Automation.AutomationElement]::ControlTypeProperty, [Windows.Automation.ControlType]::Button)
    $probe = (Find-BoardWindow).FindAll($scope, $buttons) | Where-Object { $_.Current.Name -match '\bprobe\b' } | Select-Object -First 1
    Invoke-BoardButton $probe.Current.Name
    Open-BoardRemoval
    Dismiss-BoardConfirmation '作業フォルダ 1 件'
    Wait-BoardCondition { !(Test-BoardText '1件を削除する') } '削除の確認画面が残っています'
    $tree = Join-Path (Split-Path -Parent $Sample) '追加 作業'
    if (!(Test-Path -LiteralPath (Join-Path $tree 'sample.txt'))) { throw '取り消した対象のファイルがありません' }
    Write-Output 'T08 Windows で対象と件数を確認し、削除を取り消し'
    if ($name -eq 'board-host-test') {
        Open-BoardRemoval
        Confirm-BoardSampleRemoval
        Write-Output 'T08 再確認を経て一時 Git の追加ツリー 1 件だけを削除'
    }
    $window = (Find-BoardWindow).GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
    $window.SetWindowVisualState([Windows.Automation.WindowVisualState]::Maximized)
    Wait-BoardCondition { $window.Current.WindowVisualState -eq 'Maximized' } '最大化できません'
    $last = Find-BoardWorker
    $null = $last.Handle
    Invoke-BoardQuit
    if (!$app.WaitForExit(8000)) { throw '終了を選んでも本体が残留' }
    if (!$last.WaitForExit(3000)) { throw '通常終了後に監視が残留' }
    if ($app.ExitCode -ne 0 -or $last.ExitCode -ne 0) { throw "終了コード 本体 $($app.ExitCode) 監視 $($last.ExitCode)" }
    $app = Start-Process -FilePath $exe -ArgumentList '--tray' -PassThru -WindowStyle Hidden
    Wait-BoardCondition {
        [BoardTray]::Find($app.Id, 'tray_icon_app') -ne [IntPtr]::Zero -and @(Find-BoardWorker).Count -eq 1
    } 'トレイ再起動失敗'
    if (Find-BoardWindow) { throw '最大化の復元でトレイ起動中に画面が開きました' }
    $second = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden
    if (!$second.WaitForExit(8000)) { throw 'トレイ起動後の二重起動' }
    Wait-BoardCondition { Find-BoardWindow } 'トレイ起動後に画面が開きません'
    Wait-BoardCondition { Test-BoardText '監視中' } 'トレイ起動後に復元できません'
    $window = (Find-BoardWindow).GetCurrentPattern([Windows.Automation.WindowPattern]::Pattern)
    if ($window.Current.WindowVisualState -ne 'Maximized') { throw '最大化を復元できません' }
    Write-Output 'T04 トレイからの再表示で最大化を復元'
    $window.SetWindowVisualState([Windows.Automation.WindowVisualState]::Normal)
    Wait-BoardCondition { (Find-BoardWindow).Current.BoundingRectangle -eq $normal } '最大化を戻すと位置またはサイズが異なります'
    $window.SetWindowVisualState([Windows.Automation.WindowVisualState]::Minimized)
    Invoke-BoardQuit
    if (!$app.WaitForExit(8000)) { throw '最小化からの終了に失敗しました' }
    $app = Start-Process -FilePath $exe -PassThru -WindowStyle Hidden
    Wait-BoardCondition { Test-BoardText '監視中' } '最小化からの再起動失敗'
    if ((Find-BoardWindow).Current.BoundingRectangle -ne $normal) { throw '最小化前の位置とサイズに戻りません' }
    Write-Output 'T04 最大化と通常のサイズを復元し、最小化は引き継がない'
    Invoke-BoardQuit
    if (!$app.WaitForExit(8000)) { throw '再起動後に終了できません' }
    Write-Output 'T01 トレイ起動・二重起動・Git 表示・閉じる・子と親の再起動・終了を確認'
} finally {
    foreach ($p in @($app, $second, $third)) {
        if ($p -and !$p.HasExited) { $p.Kill(); $null = $p.WaitForExit(3000) }
    }
    foreach ($p in Find-BoardWorker) { if (!$p.HasExited) { $p.Kill() } }
    Start-Sleep -Milliseconds 700
}
