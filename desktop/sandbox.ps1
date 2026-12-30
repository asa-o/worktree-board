param([Parameter(Mandatory)][ValidatePattern('^w[01345]-[A-Za-z0-9_-]{6}$')][string]$Build)
$ErrorActionPreference = 'Stop'
$dir = Join-Path $PSScriptRoot "out\$Build"
$inputDir = (Resolve-Path -LiteralPath (Join-Path $dir 'input')).Path
$git = (Get-Command git.exe -CommandType Application | Select-Object -First 1).Source
$gitDir = Split-Path (Split-Path $git)
if ((Split-Path $git -Leaf) -ne 'git.exe' -or !(Test-Path -LiteralPath "$gitDir\cmd\git.exe") -or
    !(Test-Path -LiteralPath "$gitDir\mingw64\bin\git.exe")) { throw 'Git for Windows を確認してください。' }
$distribution = $Build.StartsWith('w5-')
$integration = $distribution -or $Build.StartsWith('w4-')
$setup = $integration -or $Build.StartsWith('w3-')
$resident = $setup -or $Build.StartsWith('w1-')
$versions = if ($resident -and !$integration) { @('0.0.1') } else { @('0.0.1', '0.0.2') }
foreach ($version in $versions) {
    $installer = Get-Item -LiteralPath "$inputDir\$version\BoardProbe-x64.exe"
    if ($installer.VersionInfo.FileVersion -ne $version -or !(Test-Path -LiteralPath "$($installer.FullName).sig")) {
        throw '署名と版を確認してください。'
    }
}
$id = [guid]::NewGuid().ToString()
$tests = New-Item -ItemType Directory -Path "$dir\tests-$id"
$result = New-Item -ItemType Directory -Path "$dir\result-$id"
$guest = if ($integration) { 'guest.mjs' } elseif ($setup) { 'setup-guest.mjs' } elseif ($resident) { 'resident-guest.mjs' } else { 'guest.mjs' }
Copy-Item -LiteralPath "$PSScriptRoot\$guest" -Destination "$tests\guest.mjs"
if ($distribution) { Copy-Item -LiteralPath "$dir\offline-test" -Destination "$tests\offline-test" -Recurse }

function Invoke-SandboxTool([string[]]$Options) {
    $output = wsb.exe @Options --id $id --raw 2>&1
    if ($LASTEXITCODE) { throw ($output -join ' ') }
    if ($output) { return ($output -join [Environment]::NewLine | ConvertFrom-Json) }
}
function Invoke-GuestCommand([string]$Command) {
    $reply = Invoke-SandboxTool @('exec', '-r', 'ExistingLogin', '-c', $Command)
    if ($null -eq $reply.ExitCode -or $reply.ExitCode -ne 0) {
        throw "試験環境の終了コード $($reply.ExitCode)"
    }
}

$config = '<Configuration><Networking>Disable</Networking><ClipboardRedirection>Disable</ClipboardRedirection><VGpu>Disable</VGpu></Configuration>'
$session = Invoke-SandboxTool @('start', '--config', $config)
if ($session.Id -ne $id) { throw '試験環境を区別できません。' }
try {
    Start-Process -FilePath wsb.exe -ArgumentList 'connect','--id',$id -WindowStyle Hidden
    for ($i = 0; $i -lt 30; $i++) {
        Start-Sleep -Seconds 2
        try { Invoke-GuestCommand 'cmd.exe /c ver'; break }
        catch { if ($i -eq 29) { throw } }
    }
    # 読み取り専用の3か所と、今回新しく作った結果フォルダーだけを渡す。
    Invoke-SandboxTool @('share', '-f', $inputDir, '-s', 'C:\Input')
    Invoke-SandboxTool @('share', '-f', $gitDir, '-s', 'C:\Git')
    Invoke-SandboxTool @('share', '-f', $tests.FullName, '-s', 'C:\Tests')
    Invoke-SandboxTool @('share', '-f', $result.FullName, '-s', 'C:\Result', '-w')
    Write-Output '標準ユーザーで署名を照合して導入し、試験を開始'
    # アカウント作成も実行もネットワークを切った新品の VM 内に限定する。
    $standard = {
$ErrorActionPreference='Stop'
if (([Security.Principal.WindowsPrincipal][Security.Principal.WindowsIdentity]::GetCurrent()).IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) { exit 3 }
if (Get-Command node.exe,npm.cmd -ErrorAction SilentlyContinue) { exit 4 }
Set-Content C:\Result\os.txt ([Environment]::OSVersion.Version.ToString())
$env:PATH='C:\Git\cmd;'+$env:PATH
$env:GIT_CONFIG_NOSYSTEM=1
$env:LOCALAPPDATA=[Environment]::GetFolderPath('LocalApplicationData')
& C:\Input\verify.exe 0.0.1 install
if ($LASTEXITCODE) { exit 5 }
$node=Join-Path $env:LOCALAPPDATA 'Worktree Board 試験\versions\0.0.1\node.exe'
if (!(Test-Path -LiteralPath $node)) { exit 6 }
& $node --disable-warning=ExperimentalWarning C:\Tests\guest.mjs
exit $LASTEXITCODE
    }.ToString().Trim()
    if ($resident) {
        $standard = $standard.Replace('Worktree Board 試験', 'Worktree Board W1')
    }
    if ($integration) {
        if ($distribution) { Set-Content -LiteralPath "$tests\distribution" -Value 'test' }
        Copy-Item -LiteralPath "$PSScriptRoot\uninstall-guest.mjs" -Destination "$tests\remove.mjs"
        $standard = $standard.Replace('& $node --disable-warning=ExperimentalWarning C:\Tests\guest.mjs', '$copy=Join-Path $env:TEMP node.exe; Copy-Item -LiteralPath $node -Destination $copy; & $copy C:\Tests\remove.mjs')
    }
    $bootstrap = {
$ErrorActionPreference='Stop'
if (!(Test-Path C:\Input\verify.exe) -or !(Test-Path C:\Tests\guest.mjs)) { exit 11 }
$secret=ConvertTo-SecureString ([guid]::NewGuid().ToString()+'!Ab2') -AsPlainText -Force
$user=New-LocalUser -Name BoardProbe -Password $secret
Add-LocalGroupMember -SID S-1-5-32-545 -Member $user
$credential=[PSCredential]::new('.\BoardProbe',$secret)
$run=Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile -NonInteractive -Command START_PROBE' -WorkingDirectory C:\ -WindowStyle Hidden -LoadUserProfile -Credential $credential -PassThru -Wait
if ($run.ExitCode -ne 0) { exit $run.ExitCode }
if (SECOND_LOGON) { $run=Start-Process -FilePath powershell.exe -ArgumentList '-NoProfile -NonInteractive -Command RESUME_PROBE' -WorkingDirectory C:\ -WindowStyle Hidden -LoadUserProfile -Credential $credential -PassThru -Wait }
exit $run.ExitCode
    }.ToString().Trim()
    $resume = {
$env:LOCALAPPDATA=[Environment]::GetFolderPath('LocalApplicationData')
$env:PATH='C:\Git\cmd;'+$env:PATH
$env:GIT_CONFIG_NOSYSTEM=1
$node=Join-Path $env:LOCALAPPDATA 'Worktree Board W1\versions\0.0.1\node.exe'
& $node --disable-warning=ExperimentalWarning C:\Tests\guest.mjs --resume
exit $LASTEXITCODE
    }.ToString().Trim()
    $bootstrap = $bootstrap.Replace('SECOND_LOGON', ('$' + ($resident -and !$setup).ToString())).Replace('RESUME_PROBE', (($resume -split '\r?\n') -join '; ').Replace("'", "''"))
    $command = ($bootstrap -split '\r?\n') -join '; '
    $body = ($standard -split '\r?\n') -join '; '
    try {
        Invoke-GuestCommand ('powershell.exe -NoProfile -NonInteractive -Command "' + $command.Replace('START_PROBE', $body.Replace("'", "''")) + '"')
    } finally {
        if (Test-Path -LiteralPath "$result\update.txt") { Get-Content -LiteralPath "$result\update.txt" -Encoding UTF8 }
        if (Test-Path -LiteralPath "$result\uninstalled.txt") { Get-Content -LiteralPath "$result\uninstalled.txt" -Encoding UTF8 }
        if (Test-Path -LiteralPath "$result\os.txt") { Get-Content -LiteralPath "$result\os.txt" }
        if (Test-Path -LiteralPath "$result\metrics.json") {
            $metrics = Get-Content -Raw -Encoding UTF8 -LiteralPath "$result\metrics.json" | ConvertFrom-Json
            $metrics | ConvertTo-Json
        }
    }
    if ($metrics.phase -ne '完了') { throw '試験が完了していません。' }
    Invoke-GuestCommand 'powershell.exe -NoProfile -NonInteractive -Command "$left=@(Get-Process -Name board-probe,node,verify,BoardProbe-x64,worktree-board,worktree-board-bridge,resident-test -ErrorAction SilentlyContinue).Count; exit $left"'
    if ($distribution -and (Get-Content -LiteralPath "$result\update.txt" -Raw) -ne 'ok') { throw '更新試験が未完了です。' }
    if ($integration -and (Get-Content -LiteralPath "$result\uninstalled.txt" -Raw) -ne 'ok') { throw '解除の確認が未完了です。' }
    if ($integration) { Write-Output 'アンインストール後に試験データ5件を保持' }
    Write-Output '残留プロセス 0 件'
} finally {
    Invoke-SandboxTool @('stop')
}
