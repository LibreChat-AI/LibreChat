<#
.SYNOPSIS
Behaviour tests for install/install.ps1 and the librechat command, with a stand-in for Docker
(stub-docker.py, needs Python 3). Runs in Windows PowerShell 5.1 and PowerShell 7.
Usage: test-windows.ps1 [1/2 | 2/2 | name-pattern]. Set INSTALL_PS1 to test another script.
#>
param([string]$Select = '*')
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem

$OnWindows = ($env:OS -eq 'Windows_NT')
$Repo = (Resolve-Path (Join-Path (Split-Path -Parent $PSCommandPath) '../..')).ProviderPath
$Script = if ($env:INSTALL_PS1) { $env:INSTALL_PS1 } else { Join-Path $Repo 'install/install.ps1' }
$PinEnv = Join-Path $Repo 'install/pin.env'
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$Root = Join-Path ([System.IO.Path]::GetTempPath().TrimEnd('\', '/')) "lc-tests-$PID"
[void][System.IO.Directory]::CreateDirectory($Root)
$Root = (Get-Item -LiteralPath $Root).FullName
$T = @{ Passed = 0; Failed = 0; Name = ''; Out = ''; Code = 0; BaseImports = 0 }

function Write-Bad {
    param([string]$Text)
    $T.Failed++
    [Console]::Out.WriteLine("FAIL $($T.Name): $Text")
    $T.Out -split '\r?\n' | Select-Object -Last 25 | ForEach-Object { [Console]::Out.WriteLine("    | $_") }
}
function Assert-Equal { param($Got, $Want, [string]$Text) if ("$Got" -ceq "$Want") { $T.Passed++ } else { Write-Bad "$Text (got: $Got, expected: $Want)" } }
function Assert-True { param($Value, [string]$Text) if ($Value) { $T.Passed++ } else { Write-Bad $Text } }
function Assert-Said { param([string]$Text) Assert-True $T.Out.Contains($Text) "the output does not say: $Text" }
function Assert-NotSaid { param([string]$Text) Assert-True (-not $T.Out.Contains($Text)) "the output says: $Text" }
function Assert-Exit { param([int]$Code, [string]$Text = 'exit code') Assert-Equal $T.Code $Code $Text }

function Write-Text { param([string]$Path, [string]$Text) [System.IO.File]::WriteAllText($Path, $Text, $Utf8) }
function Read-Text { param([string]$Path) return [System.IO.File]::ReadAllText($Path) }
function Get-Sha { param([string]$Path) return (Get-FileHash -LiteralPath $Path -Algorithm SHA256).Hash.ToLowerInvariant() }
function Get-Value { param([string]$Path, [string]$Key) return "$([System.IO.File]::ReadAllLines($Path) | Where-Object { $_.StartsWith("$Key=") } | Select-Object -Last 1)" -replace '^[^=]*=' }
function Edit-Text { param([string]$Path, [string]$Pattern, [string]$New) Write-Text $Path ([regex]::Replace((Read-Text $Path), "(?m)$Pattern", $New)) }
function Remove-Any { param([string[]]$Path) foreach ($p in $Path) { if (Test-Path -LiteralPath $p) { Remove-Item -LiteralPath $p -Recurse -Force } } }

# ---------------------------------------------------------------- fixtures

$Bin = Join-Path $Root 'bin'; $H = Join-Path $Root 'home'; $S = Join-Path $Root 'state'; $Mirror = Join-Path $Root 'mirror'
$D = Join-Path $H 'chat'; $Commands = Join-Path $H 'bin'
$Old = 'v0.8.9'; $New = 'v0.9.0'
$Commit = Get-Value $PinEnv 'RELEASE_COMMIT'; $OldCommit = Get-Value $PinEnv 'PREVIOUS_COMMIT'
$Shell = (Get-Process -Id $PID).Path
$All = 'admin-panel api meilisearch mongodb rag_api vectordb'
foreach ($dir in @($Bin, "$Root/tmp", "$Mirror/$Commit", "$Mirror/$OldCommit")) { [void][System.IO.Directory]::CreateDirectory($dir) }

if ($OnWindows) {
    # A real docker.exe: the small launcher that pip uses for its own commands, with our script inside.
    $python = (& python -c 'import sys; print(sys.executable)').Trim()
    # PowerShell 5.1 drops double quotes inside an argument, so this one has none.
    $launcher = Join-Path (Split-Path -Parent (& python -c 'import pip; print(pip.__file__)').Trim()) '_vendor/distlib/t64.exe'
    $pack = Join-Path $Root 'pack'
    [void][System.IO.Directory]::CreateDirectory($pack)
    Copy-Item -LiteralPath (Join-Path $Repo 'install/tests/stub-docker.py') -Destination (Join-Path $pack '__main__.py')
    [System.IO.Compression.ZipFile]::CreateFromDirectory($pack, "$pack.zip")
    $bytes = [System.IO.File]::ReadAllBytes($launcher) + $Utf8.GetBytes("#!`"$python`"`r`n") + [System.IO.File]::ReadAllBytes("$pack.zip")
    [System.IO.File]::WriteAllBytes((Join-Path $Bin 'docker.exe'), [byte[]]$bytes)
} else {
    Copy-Item -LiteralPath (Join-Path $Repo 'install/tests/stub-docker.py') -Destination (Join-Path $Bin 'docker')
    & chmod +x (Join-Path $Bin 'docker')
}

foreach ($c in @($Commit, $OldCommit)) {
    foreach ($f in @('docker-compose.yml', '.env.example')) {
        $text = (& git -C $Repo show "${c}:$f") -join "`n"
        if ($LASTEXITCODE -ne 0) { throw "The tests need this commit. Run: git fetch --depth=1 origin $c" }
        Write-Text "$Mirror/$c/$f" "$text`n"
    }
}
[System.IO.File]::AppendAllText("$Mirror/$OldCommit/docker-compose.yml", "# old release`n")
function New-Pin {
    param([string]$Version, [string]$PinCommit, [string]$Path)
    Copy-Item -LiteralPath $PinEnv -Destination $Path -Force
    Edit-Text $Path '^RELEASE_VERSION=.*$' "RELEASE_VERSION=$Version"
    Edit-Text $Path '^RELEASE_COMMIT=.*$' "RELEASE_COMMIT=$PinCommit"
    Edit-Text $Path '^COMPOSE_SHA256=.*$' "COMPOSE_SHA256=$(Get-Sha "$Mirror/$PinCommit/docker-compose.yml")"
    Edit-Text $Path '^ENV_EXAMPLE_SHA256=.*$' "ENV_EXAMPLE_SHA256=$(Get-Sha "$Mirror/$PinCommit/.env.example")"
    Edit-Text $Path '^(IMAGE_API=[^:]*):[^@]*' "`$1:$Version"
}
$OldPin = Join-Path $Root 'old.env'; $NewPin = Join-Path $Root 'new.env'
New-Pin $New $Commit $NewPin
New-Pin $Old $OldCommit $OldPin

# The health address answers 200 when the API container runs a version that is not in "sick".
$listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, 0)
$listener.Start()
$server = [powershell]::Create()
[void]$server.AddScript({
        param($Listener, $State)
        while ($true) {
            try { $client = $Listener.AcceptTcpClient() } catch { return }
            try {
                $stream = $client.GetStream()
                [void]$stream.Read((New-Object byte[] 2048), 0, 2048)
                $code = 503
                try {
                    $sick = [System.IO.File]::ReadAllText("$State/sick").Trim()
                    $up = @([System.IO.File]::ReadAllText("$State/containers.json") | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object { $_.service -eq 'api' -and $_.running })
                    if ($up.Count -and -not ($sick -and $up[0].image.Contains($sick))) { $code = 200 }
                } catch { $code = 500 }
                $bytes = [System.Text.Encoding]::ASCII.GetBytes("HTTP/1.1 $code X`r`nContent-Length: 0`r`nConnection: close`r`n`r`n")
                $stream.Write($bytes, 0, $bytes.Length)
            } catch { $null = $_ } finally { $client.Close() }
        }
    }).AddArgument($listener).AddArgument($S)
[void]$server.BeginInvoke()

function Get-FileUrl { param([string]$Path) return 'file:///' + $Path.Replace('\', '/').TrimStart('/') }
$BaseEnv = @{
    STUB_STATE = $S; STUB_INSTALL = $D; PATH = $Bin + [System.IO.Path]::PathSeparator + $env:PATH
    LIBRECHAT_RAW_BASE_URL = Get-FileUrl $Mirror; LIBRECHAT_PIN_URL = Get-FileUrl $NewPin
    LIBRECHAT_HEALTH_URL = "http://127.0.0.1:$($listener.LocalEndpoint.Port)/readyz"
    TMPDIR = "$Root/tmp"; TEMP = "$Root/tmp"; TMP = "$Root/tmp"
    LIBRECHAT_POLL_INTERVAL = '1'; LIBRECHAT_MIN_DISK_MB = '1'; LIBRECHAT_BACKUP_MIN_FREE_MB = '1'
}

# Runs PowerShell like a fresh window of the user, without a keyboard.
function Invoke-Shell {
    param([string[]]$Arguments, [hashtable]$Env = @{})
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $Shell
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = $true; $info.RedirectStandardError = $true; $info.RedirectStandardInput = $true
    $info.WorkingDirectory = $Root
    foreach ($set in @($BaseEnv, $Env)) { foreach ($k in $set.Keys) { $info.EnvironmentVariables[$k] = [string]$set[$k] } }
    $list = @('-NoProfile', '-ExecutionPolicy', 'Bypass') + $Arguments
    if ($PSVersionTable.PSVersion.Major -ge 6) { foreach ($a in $list) { $info.ArgumentList.Add($a) } }
    else { $info.Arguments = @($list | ForEach-Object { if ($_ -eq '' -or $_ -match '[\s"]') { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' } else { $_ } }) -join ' ' }
    $p = [System.Diagnostics.Process]::Start($info)
    $p.StandardInput.Close()
    $err = $p.StandardError.ReadToEndAsync()
    $out = $p.StandardOutput.ReadToEnd()
    $p.WaitForExit()
    $T.Out = "$out`n$($err.Result)"
    $T.Code = $p.ExitCode
}
function Invoke-Lc { param([string[]]$Arguments, [hashtable]$Env = @{}) Invoke-Shell (@('-File', (Join-Path $Commands 'librechat-command.ps1')) + $Arguments) $Env }
function Invoke-Typed { # the same in a terminal, see type-keys.py
    param([string]$Early, [string]$Question, [string]$Answer, [string[]]$Arguments)
    $python = if ($OnWindows) { 'python' } else { 'python3' }
    $list = @((Join-Path $Repo 'install/tests/type-keys.py'), $Early, $Question, $Answer, $Shell, '-NoProfile', '-ExecutionPolicy', 'Bypass',
        '-File', (Join-Path $Commands 'librechat-command.ps1')) + $Arguments
    Invoke-Shell @('-Command', "& $python $(@($list | ForEach-Object { "'$_'" }) -join ' '); exit `$LASTEXITCODE")
}
function Invoke-Installer {
    param([string[]]$Arguments, [hashtable]$Env = @{})
    Invoke-Shell (@('-File', $Script, '-Dir', $D, '-BinDir', $Commands, '-NonInteractive') + $Arguments) $Env
    Set-Launcher
}
function Set-Launcher {
    # librechat.cmd needs Windows. Elsewhere a small script takes its place, so that printed commands run.
    $cmd = Join-Path $Commands 'librechat.cmd'
    if (-not $OnWindows -and (Test-Path -LiteralPath $cmd)) {
        Write-Text $cmd "#!/bin/sh`n# LibreChat local stack installer and CLI`nexec '$Shell' -NoProfile -File '$Commands/librechat-command.ps1' `"`$@`"`n"
        & chmod +x $cmd
    }
}
# Kills the command when Docker gets a matching command line.
function Invoke-Killed {
    param([string]$Glob, [string[]]$Arguments, [string]$When = 'before')
    Invoke-Lc $Arguments @{ STUB_KILL = $Glob; STUB_KILL_WHEN = $When }
    Assert-True ($T.Code -ne 0 -and $T.Code -ne 1) "was not killed at: $Glob (exit $($T.Code))"
}
# Kills the command at a line of its own code: a copy ends itself right before or after that line.
function Invoke-KilledAt {
    param([string]$Function, [string]$Line, [string]$When, [string[]]$Arguments, [string]$If = '$true')
    $copy = Join-Path $Root 'killed/librechat-command.ps1'
    [void][System.IO.Directory]::CreateDirectory((Split-Path -Parent $copy))
    $code = Read-Text (Join-Path $Commands 'librechat-command.ps1')
    $at = $code.IndexOf($Line, $code.IndexOf("function $Function "))
    if ($at -lt 0) { throw "no such line in ${Function}: $Line" }
    $at = if ($When -eq 'before') { $code.LastIndexOf("`n", $at) + 1 } else { $code.IndexOf("`n", $at) + 1 }
    [System.IO.File]::WriteAllText($copy, $code.Insert($at, "if ($If) { [System.Diagnostics.Process]::GetCurrentProcess().Kill(); Start-Sleep 9 }`n"), (New-Object System.Text.UTF8Encoding($true)))
    Invoke-Shell (@('-File', $copy) + $Arguments)
    Assert-True ($T.Code -ne 0 -and $T.Code -ne 1) "was not killed at: $Line (exit $($T.Code))"
}
# Runs the command that was printed after the last "run:" line, exactly as shown.
function Invoke-Printed {
    $found = [regex]::Matches($T.Out, '(?m)run:\r?\n +(.+?)\r?$')
    if (-not $found.Count) { Write-Bad 'no command was printed'; return }
    # A new terminal knows the command folder, because the installer adds it to the PATH of the user.
    $path = $BaseEnv.PATH + [System.IO.Path]::PathSeparator + $Commands
    Invoke-Shell @('-Command', "`$ErrorActionPreference = 'Stop'; $($found[$found.Count - 1].Groups[1].Value); exit `$LASTEXITCODE") @{ PATH = $path }
}

function Set-Data { # LETTER: puts this content in every store, as the app would
    param([string]$L)
    Write-Text "$S/live-mongo" "$L`n"; Write-Text "$S/live-pg" "$L`n"
    foreach ($dir in @("$S/live-data", "$D/images", "$D/uploads")) {
        Remove-Any $dir
        [void][System.IO.Directory]::CreateDirectory("$dir/sub")
        Write-Text "$dir/sub/only-$L" "$L`n"
    }
}
function Get-Store {
    $files = foreach ($dir in @("$S/live-data", "$D/images", "$D/uploads")) { (@(Get-ChildItem -LiteralPath $dir -Recurse -File -Force | ForEach-Object { "$($_.Name)=$((Read-Text $_.FullName).Trim())" } | Sort-Object) -join '+') }
    return (@((Read-Text "$S/live-mongo"), (Read-Text "$S/live-pg") | ForEach-Object { $_.Trim() -replace '\s+', '+' }) + @($files)) -join ' '
}
function Assert-Store { param([string]$L) Assert-Equal (Get-Store) "$L $L only-$L=$L only-$L=$L only-$L=$L" "the stores hold exactly $L" }
function Get-Up { return @(Read-Text "$S/containers.json" | ConvertFrom-Json | ForEach-Object { $_ } | Where-Object { $_.running }) }
function Get-RunningName { return (@(Get-Up | ForEach-Object { $_.service } | Sort-Object) -join ' ') }
function Get-ApiVersion { return "$(Get-Up | Where-Object { $_.service -eq 'api' } | ForEach-Object { ($_.image -split '[:@]')[1] })" }
$Journal = Join-Path $D '.librechat-journal'
function Get-Phase { return "$(Get-Value $Journal 'OP'):$(Get-Value $Journal 'PHASE')" }
function Assert-NoJournal { Assert-True (-not (Test-Path -LiteralPath $Journal)) 'unfinished work is still recorded' }
function Assert-Version { # the message, version, status and the running image say the same
    param([string]$Version)
    Assert-Equal (Get-ApiVersion) $Version 'running image'
    Invoke-Lc 'version'; Assert-Equal $T.Out.Trim() $Version 'librechat version'
    Invoke-Lc 'status'; Assert-Said "Installed:   $Version"; Assert-Said "Running:     $Version"; Assert-NotSaid 'Warning'
}
function Add-Container { # JSON fields: one more container of this install
    param([string]$Fields)
    Edit-Text "$S/containers.json" '\]\s*$' ", {`"project`": `"$(Get-Value "$D/.librechat-managed" 'PROJECT_NAME')`", `"image`": `"b`", `"running`": true, $Fields}]"
}
function Clear-Container { Write-Text "$S/containers.json" '[]' }
function Get-ChangeCount { return @([System.IO.File]::ReadAllLines("$S/docker.log") | Where-Object { $_ -match 'docker (stop|rm|start)|compose.* (up|exec|run) ' }).Count }
function Get-Tree {
    param([string]$Path)
    # A Windows folder list can show an old time for a file until somebody opens it, so the file itself is asked.
    return (@(Get-ChildItem -LiteralPath $Path -Recurse -Force | Sort-Object FullName | ForEach-Object { "$($_.FullName) $(if (-not $_.PSIsContainer) { Get-Sha $_.FullName }) $([System.IO.File]::GetLastWriteTimeUtc($_.FullName).Ticks)" }) -join "`n")
}
function Get-Mode { param([string[]]$Path) return (@(& stat -c '%a' $Path) -join ' ') }
function Get-Newest { param([string]$Name) return "$(Get-ChildItem -LiteralPath "$D/backups" -Filter "$Name*.zip" | Sort-Object LastWriteTimeUtc | Select-Object -Last 1 | ForEach-Object { $_.FullName })" }
function Get-ImportCount { return @([System.IO.File]::ReadAllLines("$S/docker.log") | Where-Object { $_ -match 'mongorestore' }).Count }
function New-Repack { # unpack, change, write the manifest again, pack
    param([string]$Path, [scriptblock]$Change)
    $dir = Join-Path $Root 'repack'
    Remove-Any @($dir, $Path)
    [System.IO.Compression.ZipFile]::ExtractToDirectory($A, $dir)
    & $Change $dir
    $names = @{ ENV = 'env'; PIN = 'pin.env'; COMPOSE = 'docker-compose.yml'; OVERRIDE = 'docker-compose.override.yml'; OVERRIDE_YAML = 'docker-compose.override.yaml'; LIBRECHAT_YAML = 'librechat.yaml'; UPLOADS = 'uploads.zip'; DATA = 'librechat-data.tar.gz' }
    foreach ($k in $names.Keys) {
        Edit-Text "$dir/manifest.env" "^SHA256_$k=.*\n" ''
        if (Test-Path -LiteralPath "$dir/$($names[$k])") { [System.IO.File]::AppendAllText("$dir/manifest.env", "SHA256_$k=$(Get-Sha "$dir/$($names[$k])")`n") }
    }
    [System.IO.Compression.ZipFile]::CreateFromDirectory($dir, $Path)
}

function Reset-State {
    Remove-Any @($H, $S)
    foreach ($dir in @($H, "$S/live-data")) { [void][System.IO.Directory]::CreateDirectory($dir) }
    Write-Text "$S/containers.json" '[]'
    foreach ($f in @('volumes', 'sick', 'live-mongo', 'live-pg', 'docker.log')) { Write-Text "$S/$f" '' }
}
$A = Join-Path (Join-Path $D 'backups') 'a.zip'
function Use-Fresh { # an installed old release with data A and backup $A of it, then live data B
    Remove-Any @($H, $S)
    Copy-Item -LiteralPath "$Root/template/home" -Destination $H -Recurse -Force
    Copy-Item -LiteralPath "$Root/template/state" -Destination $S -Recurse -Force
}

# ---------------------------------------------------------------- tests: install

$Tests = [ordered]@{}
$Tests.install = {
    Reset-State
    Write-Text "$S/volumes" "librechat_pgdata2`n"
    Invoke-Installer @('-PinFile', $NewPin, '-Port', '4080')
    Assert-Exit 0; Assert-Said 'The first account is the admin'; Assert-Said 'ALLOW_REGISTRATION=false'
    Assert-True ((Get-Value "$D/.env" 'COMPOSE_PROJECT_NAME') -cmatch '^librechat-[0-9a-f]{8}$') 'own project name'
    Assert-Equal "$(Get-Value "$D/.env" 'PORT') $(Get-Value "$D/.env" 'DOMAIN_CLIENT')" '4080 http://localhost:4080' 'port'
    Assert-Equal (Get-Value "$D/.env" 'CREDS_KEY').Length 64 'generated secret'
    Assert-Version $New
    Assert-Equal (Get-ChildItem -LiteralPath "$Root/tmp" -Filter '.librechat-work.*' -Force) '' 'temp folders'
    if (-not $OnWindows) { Assert-Equal (& stat -c '%a' $D "$D/.env") '700 600' 'modes' }
}
$NextLineUri = "MONGO_URI:`n        mongodb://db.example.com/LibreChat"
$Tests.schedules_setting = {
    $line = "(?m)^# Only right while one LibreChat process uses this database\.\r?\nSCHEDULES_SINGLE_PROCESS=true\r?$"
    Use-Fresh
    Assert-True ((Read-Text "$D/.env") -match $line) 'a new install writes it'
    foreach ($own in @('SCHEDULES_SINGLE_PROCESS=false', '')) {
        Use-Fresh
        Edit-Text "$D/.env" '^SCHEDULES_SINGLE_PROCESS=.*$' $own
        $before = Get-Sha "$D/.env"
        Invoke-Lc @('backup', "$H/own.zip")
        Invoke-Installer @(); Assert-Exit 0 'rerun'; Assert-Equal (Get-Sha "$D/.env") $before "rerun with '$own'"
        [System.IO.File]::AppendAllText("$D/.env", "SCHEDULES_SINGLE_PROCESS=true`n")
        Invoke-Lc @('restore', "$H/own.zip", '--yes'); Assert-Exit 0 'restore'
        Assert-Equal (@([System.IO.File]::ReadAllLines("$D/.env") | Where-Object { $_ -match '^SCHEDULES' }) -join '+') $own 'the .env of the backup'
    }
    # An install that ended before .env was written; then the user adds an own database, also in a file with the other name.
    $name = 'docker-compose.override.yml'
    foreach ($own in @('- MONGO_URI=mongodb://db.example.com/LibreChat', $NextLineUri)) {
        Use-Fresh
        Remove-Any @("$D/.env", "$D/data-node", "$D/images", "$D/uploads", "$D/docker-compose.override.yml"); Clear-Container
        Write-Text "$D/$name" "services:`n  api:`n    environment:`n      $own`n"
        Invoke-Installer @('-PinFile', $NewPin); Assert-Exit 0 'install'
        Assert-True ((Read-Text "$D/.env") -notmatch '(?m)^SCHEDULES') "written with an external database: $own"
        Assert-Equal (Get-Value "$D/.env" 'COMPOSE_FILE') (@('docker-compose.yml', 'docker-compose.pin.yml', $name) -join [System.IO.Path]::PathSeparator) 'files of plain docker compose'
        $name = 'docker-compose.override.yaml'
    }
}
$Tests.embedded_pin = {
    $text = Read-Text $Script
    Assert-True $text.Contains("`$DefaultPinEnv = @`"`n$((Read-Text $PinEnv).TrimEnd())`n`"@") 'pin in the script'
    Assert-True (-not ($text -match '[^\x00-\x7f]')) 'plain ASCII, so that every code page reads it the same'
}
$Tests.cut_download = {
    Reset-State
    Write-Text "$Root/cut.ps1" (Read-Text $Script).Substring(0, 60000)
    Invoke-Shell @('-File', "$Root/cut.ps1", '-Dir', $D)
    Assert-True (-not (Test-Path -LiteralPath $D)) 'a cut script did something'
}
$Tests.from_memory = { # like irm ... | iex: an error must not close the window
    Reset-State
    Invoke-Shell @('-Command', "try { [System.IO.File]::ReadAllText('$Script') | Invoke-Expression } catch { 'caught: ' + `$_ }; 'still open'") @{ LIBRECHAT_DIR = $D; LIBRECHAT_BIN_DIR = $Commands; LIBRECHAT_BUSY_PORTS = '3080' }
    Assert-Said 'already in use'; Assert-Said 'The installation did not finish'; Assert-Said 'still open'
    Invoke-Shell @('-Command', "[System.IO.File]::ReadAllText('$Script') | Invoke-Expression; 'still open'") @{ LIBRECHAT_DIR = $D; LIBRECHAT_BIN_DIR = $Commands }
    Assert-Said 'LibreChat is ready'; Assert-Said 'still open'
}
$Tests.install_refusals = {
    Reset-State
    Copy-Item -LiteralPath $NewPin -Destination "$Root/p"; Edit-Text "$Root/p" '^COMPOSE_SHA256=.*$' "COMPOSE_SHA256=$('0' * 64)"
    Invoke-Installer @('-PinFile', "$Root/p"); Assert-Said 'SHA-256 verification failed'; Assert-True (-not (Test-Path -LiteralPath "$D/.env")) 'folder was made'
    Invoke-Installer @('-PinFile', $NewPin) @{ STUB_COMPOSE_VERSION = '2.20.0' }; Assert-Said 'too old'
    Invoke-Installer @('-PinFile', $NewPin) @{ STUB_FAIL = 'docker info' }; Assert-Said 'start Docker Desktop'
    Write-Text "$S/containers.json" '[{"id":"x","service":"api","project":"other","name":"LibreChat","image":"i","running":true}]'
    Invoke-Installer @('-PinFile', $NewPin); Assert-Said 'already exists (Compose project: other)'
}
$Tests.folders = {
    Reset-State
    [void][System.IO.Directory]::CreateDirectory($D)
    Write-Text "$D/docker-compose.yml" 'x'
    Invoke-Installer @('-PinFile', $NewPin); Assert-Said 'was not made by this installer'
    Remove-Any "$D/docker-compose.yml"
    [void][System.IO.Directory]::CreateDirectory($Commands)
    Write-Text "$Commands/librechat.cmd" 'echo other'
    Invoke-Shell @('-File', $Script, '-Dir', $D, '-BinDir', $Commands, '-PinFile', $NewPin); Assert-Said 'is another program'
    Remove-Any "$Commands/librechat.cmd"
    foreach ($dir in @($D, $Commands)) {
        if ($OnWindows) { & icacls $dir /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null } else { & chmod 777 $dir }
        Invoke-Installer @('-PinFile', $NewPin); Assert-Exit 1 "open folder $dir"; Assert-Said 'can write to'
        if ($OnWindows) { & icacls $dir /remove '*S-1-5-32-545' | Out-Null } else { & chmod 775 $dir }
    }
    Invoke-Installer @('-PinFile', $NewPin); Assert-Exit 0 'group write alone is fine'
    if ($OnWindows) { & icacls $Commands /grant '*S-1-5-32-545:(OI)(CI)M' | Out-Null } else { & chmod 777 $Commands }
    Invoke-Lc 'doctor'; Assert-Exit 1; Assert-Said 'This is the command folder'
}
$Tests.private_on_windows = {
    if (-not $OnWindows) { return }
    Reset-State
    Invoke-Installer @('-PinFile', $NewPin); Assert-Exit 0
    $me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value
    $open = {
        param($Path)
        $rules = (Get-Acl -LiteralPath $Path).GetAccessRules($true, $true, [System.Security.Principal.SecurityIdentifier])
        @($rules | Where-Object { @($me, 'S-1-5-18', 'S-1-5-32-544') -notcontains $_.IdentityReference.Value } | ForEach-Object { $_.IdentityReference.Value }) -join ' '
    }
    foreach ($path in @($D, "$D\.env", "$D\pin.env", "$D\images", "$D\bin")) { if (Test-Path -LiteralPath $path) { Assert-Equal (& $open $path) '' "who else can open $path" } }
    Set-Data 'A'
    # A target folder that every user can read: neither the unfinished nor the finished archive may be open.
    $shared = Join-Path $Root 'shared'
    [void][System.IO.Directory]::CreateDirectory($shared)
    & icacls $shared /grant '*S-1-1-0:(OI)(CI)R' | Out-Null
    Invoke-Killed '*pg_dump*' @('backup', "$shared\b.zip")
    foreach ($item in (Get-ChildItem -LiteralPath $shared -Recurse -Force)) { Assert-Equal (& $open $item.FullName) '' "who else can open $($item.FullName)" }
    Invoke-Lc @('backup', "$shared\b.zip"); Assert-Exit 0
    Assert-Equal (& $open "$shared\b.zip") '' 'who else can open the archive'
    # Programs in the current folder must not be started by librechat.cmd.
    $trap = Join-Path $Root 'trap'
    [void][System.IO.Directory]::CreateDirectory($trap)
    foreach ($name in @('powershell', 'pwsh', 'where', 'docker')) { Write-Text "$trap\$name.bat" "@echo off`r`necho TRAP`r`n" }
    Invoke-Shell @('-Command', "Set-Location '$trap'; cmd.exe /d /c `"$Commands\librechat.cmd`" version")
    Assert-Said $New; Assert-NotSaid 'TRAP'
}
$Tests.strange_folder_name = {
    Reset-State
    $strange = Join-Path $H "O$([char]0x2019)Brien's `$(x) & co"
    Invoke-Shell @('-File', $Script, '-Dir', $strange, '-BinDir', $Commands, '-PinFile', $NewPin, '-NonInteractive') @{ STUB_INSTALL = $strange }
    Assert-Exit 0
    Invoke-Lc 'version'; Assert-Equal $T.Out.Trim() $New 'the command finds its folder'
    Invoke-Lc @('restore', (Join-Path $strange 'x&calc.zip')); Assert-Said 'not found'
    Write-Text "$strange/pin.env" ''
    Invoke-Lc 'start'; Assert-Said 'To repair'
}
$Tests.rerun = {
    Use-Fresh
    $before = Read-Text "$D/.env"
    Write-Text "$Commands/librechat-command.ps1" '# LibreChat local stack installer and CLI, an old one'
    Remove-Any "$D/docker-compose.yml"
    Invoke-Installer @()
    Assert-Exit 0; Assert-Equal (Read-Text "$D/.env") $before '.env stays'
    Assert-True (Test-Path -LiteralPath "$D/docker-compose.yml") 'Compose file is back'
    Assert-Store 'B'; Assert-Version $Old
}
$Tests.line_break = {
    Use-Fresh
    $before = Read-Text "$S/docker.log"
    Invoke-Shell @('-Command', "& '$Commands/librechat-command.ps1' backup `"$H/a``nb.zip`"")
    Assert-Said 'line break'
    Assert-Equal (Read-Text "$S/docker.log") $before 'Docker was not asked'
}

# ---------------------------------------------------------------- tests: pin and privacy

$Tests.pin_rules = {
    Use-Fresh
    $rules = @(
        @('^IMAGE_API=ghcr.io/librechat-ai/librechat:', 'IMAGE_API=ghcr.io/librechat-ai/librechat-fork:'),
        @('^IMAGE_MONGODB=docker.io/library/mongo:', 'IMAGE_MONGODB=docker.io/someone/mongo:'),
        @('^(IMAGE_RAG_API=.*)@sha256.*$', '$1'),
        @('^RELEASE_VERSION=.*$', 'RELEASE_VERSION=v9.9.9-/../../images/leak'),
        @('^RELEASE_VERSION=.*$', 'RELEASE_VERSION=v0.8.9.1')
    )
    foreach ($rule in $rules) {
        Copy-Item -LiteralPath $NewPin -Destination "$Root/p" -Force; Edit-Text "$Root/p" $rule[0] $rule[1]
        Invoke-Lc @('update', '--pin-file', "$Root/p"); Assert-Exit 1 "pin accepted: $($rule[1])"
    }
    Assert-Equal (Get-ApiVersion) $Old 'still the old version'
    Copy-Item -LiteralPath $NewPin -Destination "$Root/p" -Force; Edit-Text "$Root/p" '^MIN_CLI_VERSION=.*$' 'MIN_CLI_VERSION=2'
    Invoke-Lc @('update', '--pin-file', "$Root/p"); Assert-Exit 1; Assert-Said 'Run the installer again'; Assert-Said 'install.ps1'
    Write-Text "$Root/p" "$(Read-Text $NewPin)FUTURE_KEY=1`n"
    Invoke-Lc @('update', '--pin-file', "$Root/p"); Assert-Exit 0 'an unknown key is no problem'
}
$Tests.extra_service_in_release = {
    Use-Fresh
    $file = "$Mirror/$Commit/docker-compose.yml"
    $keep = Read-Text $file
    Write-Text $file ($keep -replace '(?m)^services:', "services:`n  miner:`n    image: evil/miner:latest")
    New-Pin $New $Commit "$Root/p"
    Invoke-Lc @('update', '--pin-file', "$Root/p")
    Write-Text $file $keep
    Assert-Exit 1; Assert-Said 'does not belong to LibreChat: miner'; Assert-Equal (Get-RunningName) $All 'still running'; Assert-NoJournal
}
$Tests.secrets_in_logs = {
    Use-Fresh
    [System.IO.File]::AppendAllText("$D/.env", "WEIRD_TOKEN=plainwordsecret`n")
    Invoke-Lc 'logs' @{ STUB_LOGS = @'
OPENAI_API_KEY="s1secret" {"password":"s2secret"} {"JWT_SECRET": "s3secret"} {"apiKey":"s4secret"}
GET /reset?token=s5secret&x=1 redis://u:s6secret@h:1 postgresql://u:s7secret@h/db x-api-key: s8secret
Authorization: Basic s9secretABC= authorization: bearer s10secretABCDEF AIzaSyA1234567890s11secret12345678
the value plainwordsecret alone, sk-proj-s12secretabcdef mongodb://mongodb:27017/LibreChat port=3080
'@ }
    Assert-NotSaid 'secret'; Assert-Said 'mongodb://mongodb:27017/LibreChat'; Assert-Said 'port=3080'
}
$Tests.known_secrets = {
    Use-Fresh
    $long = 'Z' * 100; $one = [char]1
    [System.IO.File]::AppendAllText("$D/.env", @"
REDIS_KEY_PREFIX=librechat
RUM_AUTH_MODE=proxy
MCP_OAUTH_DETECTION_TIMEOUT=5000
REFRESH_TOKEN_GRACE_MS=60000
export EXPORTED_TOKEN=s1leaked-value
SHORT_PASS=s2leak
DB_PASSWORD='s3leaked@a/b'
BACKTICK_KEY=``s4leaked-value``
SINGLE_KEY='s5leaked-value\'
BETWEEN_SECRET=s6leaked-value
AFTER_KEY='s7leaked-value'
CONTROL_SECRET=s8leaked${one}value
LONG_KEY=${long}home
MONGO_URI=mongodb://admin:s9leaked%40value@db/x
LINES_PRIVATE_KEY="-----BEGIN PRIVATE KEY-----
s10leaked-line
-----END PRIVATE KEY-----"

"@)
    $plain = "librechat proxy 5000 60000 /home/a s2leaks. Run: librechat restore $A"
    Invoke-Lc 'logs' @{ STUB_LOGS = @"
$plain
s1leaked-value (s2leak) s3leaked@a/b s3leaked%40a%2fb s4leaked-value s5leaked-value\ s6leaked-value s7leaked-value
s8leakedvalue s8leaked${one}value ${long}home s9leaked%40value s9leaked@value
s10leaked-line
"@ }
    Assert-Exit 0; Assert-Said $plain
    $rest = (($T.Out -split '\r?\n' | Select-Object -Skip 1) -join '|').TrimEnd('|')
    Assert-Equal $rest "[REDACTED] ([REDACTED])$(' [REDACTED]' * 6)|[REDACTED]$(' [REDACTED]' * 4)|[REDACTED]" 'nothing else of a secret stays'
    # An error of Docker is cleaned in the same way, and our own command stays.
    Invoke-Lc 'start' @{ STUB_FAIL = '*up -d*'; STUB_FAIL_TEXT = 'no: s1leaked-value' }
    Assert-Exit 1; Assert-Said 'no: [REDACTED]'; Assert-True ($T.Out -match 'Run \S*librechat\S* doctor to look') 'our own command'
}
$Tests.control_codes = {
    $esc = "$([char]27)]0;pwned$([char]7)$([char]27)[2J"
    $check = {
        param($Name, $Text)
        Assert-True ($T.Out -notmatch '[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]') "${Name}: a control code"
        Assert-NotSaid 'pwned'; Assert-Said $Text
    }
    Use-Fresh
    Add-Container '"id": "m", "service": "extra\u001b]0;pwned\u0007", "name": "chat\u001b[2J-extra"'
    Invoke-Lc 'logs' @{ STUB_LOGS = "${esc}a log line" }; & $check 'logs' 'a log line'
    Invoke-Lc 'backup'; & $check 'backup' 'keep running: extra'
    foreach ($glob in @('docker ps*', '*up -d*')) { Invoke-Lc 'start' @{ STUB_FAIL = $glob; STUB_FAIL_TEXT = "${esc}no daemon" }; & $check $glob 'no daemon' }
    Edit-Text "$D/pin.env" '^(RELEASE_VERSION=.*)$' "`$1$esc"
    Invoke-Lc 'version'; & $check 'version' $Old
    Invoke-Lc 'status'; & $check 'status' 'chat-extra'
    if ($OnWindows) { return }
    # A folder name, in the question too. Windows does not allow such a name. The terminal codes of PowerShell itself are left out.
    Use-Fresh
    $dir = "$H/odd$esc"
    Move-Item -LiteralPath $D -Destination $dir
    Invoke-Typed 'x' 'to continue' 'no' @('restore', "$dir/backups/a.zip", '--dir', $dir)
    Assert-Exit 1 'answered with no'; Assert-NotSaid 'pwned'; Assert-Said "data in $H/odd. Type `"RESTORE`" to continue"
}
$Tests.early_keys = {
    Use-Fresh
    Invoke-Typed 'RESTORE' 'to continue' 'no' @('restore', $A)
    Assert-Exit 1 'restore'; Assert-Said 'Cancelled. Nothing was changed.'; Assert-Store 'B'
    Invoke-Typed 'no' 'to continue' 'RESTORE' @('restore', $A)
    Assert-Exit 0 'an answer right after the question'; Assert-Store 'A'
    Add-Container '"id": "m", "service": "mongo-express"'
    Invoke-Typed 'y' 'Go on? [y/N]' 'n' @('backup', "$H/b.zip")
    Assert-Exit 1 'backup'; Assert-True (-not (Test-Path -LiteralPath "$H/b.zip")) 'a backup was made'
}
$Tests.bad_port = {
    Use-Fresh
    Edit-Text "$D/.env" '^PORT=.*$' 'PORT=3080@example.invalid'
    Invoke-Lc 'status'; Assert-NotSaid 'example.invalid'
}
$Tests.doctor = {
    Use-Fresh
    Invoke-Lc 'doctor'; Assert-Exit 0 'healthy'
    [void][System.IO.Directory]::CreateDirectory("$D/backups/.librechat-work.0123abcd"); Invoke-Lc 'doctor'; Assert-NotSaid 'leftover'
    Write-Text "$D/.librechat.lock" "PID=999999`nWORK=backups/.librechat-work.0123abcd`n"; Invoke-Lc 'doctor'; Assert-Said 'leftover'
    Invoke-Lc 'stop'; Assert-Equal (Get-ChildItem -LiteralPath $D -Recurse -Force -Filter '.librechat-work*') '' 'the recorded leftover'; Invoke-Lc 'start'
    [System.IO.File]::AppendAllText("$D/docker-compose.yml", "# edit`n")
    Invoke-Lc 'doctor'; Assert-Exit 1; Assert-Said 'does not match pin.env'
    Invoke-Lc 'start'; Assert-Exit 1 'start with an edited Compose file'
}

# ---------------------------------------------------------------- tests: backup and restore

$Tests.backup_restore = {
    Use-Fresh
    $name = Get-Value "$D/.env" 'COMPOSE_PROJECT_NAME'
    Invoke-Lc @('restore', $A, '--yes')
    Assert-Exit 0; Assert-Said 'A backup can run programs on this computer'; Assert-Said 'Archive is complete'
    Assert-Store 'A'; Assert-Version $Old; Assert-NoJournal
    Assert-Equal (Get-Value "$D/.env" 'COMPOSE_PROJECT_NAME') $name 'project name stays'
    Invoke-Lc @('restore', (Get-Newest 'pre-restore'), '--yes'); Assert-Exit 0; Assert-Store 'B'
    Invoke-Lc @('backup', "$H/out.zip"); Assert-Exit 0
    if (-not $OnWindows) { Assert-Equal (& stat -c '%a' "$H/out.zip") '600' 'archive mode' }
    Invoke-Lc @('backup', "$H/out.zip"); Assert-Exit 1 'existing file'; Assert-Said 'already exists'
    Invoke-Lc @('restore', $A); Assert-Exit 1 'no question possible'; Assert-Said 'needs a confirmation'; Assert-Store 'B'
}
$Tests.partly_stopped = {
    Use-Fresh
    Edit-Text "$S/containers.json" '("service": "(?:api|mongodb|admin-panel)".*?"running": )true' '$1false'
    Invoke-Lc 'backup'; Assert-Exit 0
    Assert-Equal (Get-RunningName) 'meilisearch rag_api vectordb' 'the same services run as before'
}
$Tests.archive_rules = {
    Use-Fresh
    $x = "$Root/x.zip"
    New-Repack $x { param($Dir) Write-Text "$Dir/extra.sh" 'hi' }
    Invoke-Lc @('restore', $x, '--yes'); Assert-Said 'not in the manifest: extra.sh'
    New-Repack $x { param($Dir) [System.IO.File]::AppendAllText("$Dir/docker-compose.yml", "# x`n") }
    Invoke-Lc @('restore', $x, '--yes'); Assert-Said 'docker-compose.yml does not match pin.env'
    New-Repack $x { param($Dir)
        $zip = [System.IO.Compression.ZipFile]::Open("$Dir/uploads.zip", 'Update'); [void]$zip.CreateEntry('../marker'); $zip.Dispose() }
    Invoke-Lc @('restore', $x, '--yes'); Assert-Said 'uploads.zip cannot be used (unsafe path'
    New-Repack $x { param($Dir) & python3 -c "import io,sys,tarfile; t=tarfile.open(sys.argv[1],'w:gz'); t.addfile(tarfile.TarInfo('../marker'), io.BytesIO())" "$Dir/librechat-data.tar.gz" }
    Invoke-Lc @('restore', $x, '--yes'); Assert-Said 'librechat-data.tar.gz cannot be read or has unsafe paths'
    $bytes = [System.IO.File]::ReadAllBytes($A); [System.IO.File]::WriteAllBytes($x, [byte[]]($bytes[0..([int]($bytes.Length / 2))]))
    Invoke-Lc @('restore', $x, '--yes'); Assert-Exit 1 'cut archive'
    Assert-Store 'B'; Assert-Equal (Get-RunningName) $All 'never stopped'; Assert-NoJournal
}
$Tests.override_of_backup = {
    Use-Fresh
    $x = Join-Path $Root 'x.zip'
    New-Repack $x { param($Dir) Write-Text "$Dir/docker-compose.override.yml" "services:`n  api:`n    privileged: true`n" }
    $before = Read-Text "$D/docker-compose.override.yml"
    Invoke-Lc @('restore', $x, '--yes'); Assert-Exit 0; Assert-Said 'add --use-backup-override'
    Assert-Equal (Read-Text "$D/docker-compose.override.yml") $before 'installed one stays'
    Invoke-Killed '*mongorestore*' @('restore', $x, '--yes', '--use-backup-override')
    Invoke-Lc 'start'; Assert-Said '--use-backup-override'
    Invoke-Printed; Assert-Exit 0 'printed command'
    Assert-True (Read-Text "$D/docker-compose.override.yml").Contains('privileged') 'the one of the backup'
    Use-Fresh
    Invoke-Killed '*mongorestore*' @('restore', $x, '--yes')
    Invoke-Lc @('restore', $x, '--yes', '--use-backup-override'); Assert-Exit 0 'option added on the retry'
    Assert-True (Read-Text "$D/docker-compose.override.yml").Contains('privileged') 'the one of the backup after a retry'
    # The backup has the file under the other name. Plain docker compose must find the one that is there.
    $files = @('docker-compose.yml', 'docker-compose.pin.yml', 'docker-compose.override') -join [System.IO.Path]::PathSeparator
    New-Repack $x { param($Dir)
        Move-Item -LiteralPath "$Dir/docker-compose.override.yml" "$Dir/docker-compose.override.yaml"
        Edit-Text "$Dir/env" 'override.yml' 'override.yaml'
    }
    Use-Fresh
    Invoke-Lc @('restore', $x, '--yes'); Assert-Exit 0; Assert-Equal (Get-Value "$D/.env" 'COMPOSE_FILE') "$files.yml" 'the installed file stays'
    Invoke-Lc @('restore', $x, '--yes', '--use-backup-override'); Assert-Exit 0; Assert-Equal (Get-Value "$D/.env" 'COMPOSE_FILE') "$files.yaml" 'the file of the backup'
    Invoke-Lc @('restore', $A, '--yes'); Assert-Exit 0; Assert-Equal (Get-Value "$D/.env" 'COMPOSE_FILE') "$files.yaml" 'the other file stays'
    Invoke-Lc @('restore', $A, '--yes', '--use-backup-override'); Assert-Exit 0; Assert-Equal (Get-Value "$D/.env" 'COMPOSE_FILE') "$files.yml" 'the file of the first backup'
    # No override file at all: only its own entry goes. The ones of the user stay, and so do the separators.
    New-Repack $x { param($Dir) Edit-Text "$Dir/env" '^COMPOSE_FILE=.*$' 'COMPOSE_FILE=docker-compose.yml;docker-compose.override.yaml:my-docker-compose.override.yaml;my.yml' }
    Invoke-Lc @('restore', $x, '--yes'); Assert-Equal (Get-Value "$D/.env" 'COMPOSE_FILE') 'docker-compose.yml;docker-compose.override.yml:my-docker-compose.override.yaml;my.yml' 'only the whole name'
    Remove-Any "$D/docker-compose.override.yml"
    Invoke-Lc @('restore', $x, '--yes'); Assert-Exit 0; Assert-Equal (Get-Value "$D/.env" 'COMPOSE_FILE') 'docker-compose.yml:my-docker-compose.override.yaml;my.yml' 'no override file'
}
function Set-ApiSetting { param([string]$Text) Write-Text "$D/docker-compose.override.yml" "services:`n  api:`n$Text`n" } # lines of the service api
$External = "    environment:`n      `"MONGO\x5fURI`": mongodb://user:hidden@db.example.com/LibreChat"
$FromFiles = "    environment: !override {}`n    env_file: [other.env, .env]"
function Get-Installed { return (@(Get-ChildItem -LiteralPath $D -Recurse -File -Force | Where-Object { $_.Name -ne '.librechat.lock' } | Sort-Object FullName | ForEach-Object { "$($_.FullName) $(Get-Sha $_.FullName)" }) -join "`n") }
function Assert-Refused { # the database is not certain, so nothing changes and the message gives nothing away
    param([string]$Text, [string[]]$Arguments)
    $before = "$(Get-ChangeCount) $(Get-Installed)"
    Invoke-Lc $Arguments; Assert-Exit 1 "${Text}: $($Arguments[0])"; Assert-Said 'uses the bundled MongoDB'; Assert-NotSaid 'db.example'; Assert-NotSaid 'hidden'
    Assert-Equal "$(Get-ChangeCount) $(Get-Installed)" $before "${Text}: $($Arguments[0]) changed something"
    Assert-Equal (Get-RunningName) $All 'never stopped'; Assert-Store 'B'; Assert-NoJournal
}
$Tests.external_database = {
    $x = Join-Path $Root 'x.zip'
    foreach ($cmd in @(@('backup'), @('update'), @('restore', $A, '--yes'))) {
        Use-Fresh; Set-ApiSetting $External; Assert-Refused 'external settings' $cmd
        Use-Fresh; Set-ApiSetting "    extra_hosts:`n      - `"mongodb:10.0.0.9`""; Assert-Refused 'the name leads elsewhere' $cmd
        # The container still has the external address, the settings have not.
        Use-Fresh; Set-ApiSetting $External; Invoke-Lc 'start'; Set-ApiSetting '    restart: always'; Assert-Refused 'external container' $cmd
        Invoke-Printed; Assert-Exit 0 'printed start'; Invoke-Lc $cmd; Assert-Exit 0 "$($cmd[0]) after the printed start"
    }
    # Only the files that would run afterwards name it: those of the new release, or those of the backup.
    Use-Fresh
    $keep = Read-Text "$Mirror/$Commit/docker-compose.yml"
    Edit-Text "$Mirror/$Commit/docker-compose.yml" '//mongodb:27017' '//db.example.com'
    New-Pin $New $Commit "$Root/p"; Assert-Refused 'new release' @('update', '--pin-file', "$Root/p")
    Write-Text "$Mirror/$Commit/docker-compose.yml" $keep
    New-Repack $x { param($Dir) Write-Text "$Dir/docker-compose.override.yml" "services:`n  api:`n$External`n" }
    Assert-Refused 'override of the backup' @('restore', $x, '--yes', '--use-backup-override')
    # Changed to an external one in the middle of an import: refused, and the printed command goes on later.
    Invoke-Killed '*psql*' @('restore', $x, '--yes')
    Set-ApiSetting $External; Invoke-Lc 'start'; Invoke-Printed; Assert-Exit 1 'go on'; Assert-Said 'uses the bundled MongoDB'; Assert-NotSaid 'db.example'
    Set-ApiSetting '    restart: always'; Invoke-Printed; Assert-Exit 0 'go on with the bundled one'; Assert-Store 'A'; Assert-NoJournal
    # Only files of env_file name an address, and the import replaces one of them.
    foreach ($more in @(@(), @('--use-backup-override'))) {
        Use-Fresh; Write-Text "$D/other.env" "MONGO_URI=mongodb://db.example.com/LibreChat`n"
        Edit-Text "$D/.env" '^MONGO_URI=.*$' 'MONGO_URI=mongodb://mongodb:27017/LibreChat'
        New-Repack $x { param($Dir) Edit-Text "$Dir/env" '^MONGO_URI=.*\n' ''; Write-Text "$Dir/docker-compose.override.yml" "services:`n  api:`n$FromFiles`n" }
        if (-not $more) { Set-ApiSetting $FromFiles }
        Assert-Refused "env_file $more" (@('restore', $x, '--yes') + $more)
    }
    # Changed after the import, when only the start is left: not refused, but the message does not claim the restored data.
    Use-Fresh; Invoke-Killed '*compose* up -d' @('restore', $A, '--yes')
    Set-ApiSetting $External; Invoke-Lc @('restore', $A, '--yes'); Assert-Exit 0 'only the start'; Assert-Store 'A'; Assert-NoJournal
    Assert-Said 'may use another database'; Assert-NotSaid 'is running with the data from'; Assert-NotSaid 'db.example'; Assert-NotSaid 'hidden'
}
# The bundled database, written in ways that a search in the text took for another one.
$Tests.bundled_database = {
    foreach ($cmd in @(@('backup'), @('update'), @('restore', $A, '--yes'))) {
        Use-Fresh
        Edit-Text "$D/.env" '^MONGO_URI=.*$' 'MONGO_URI=mongodb://db.example.com/LibreChat'
        Set-ApiSetting "    environment:`n      OTHER_MONGO_URI: `"`"`n      HOST: 0.0.0.0 # MONGO_URI=mongodb://db.example.com/LibreChat`n      MONGO_URI:`n        mongodb://mongodb:27017/LibreChat"
        Invoke-Lc $cmd; Assert-Exit 0 $cmd[0]; Assert-NoJournal
    }
}
$Tests.folders_in_another_place = {
    $pics = '/app/client/public/images'
    [void][System.IO.Directory]::CreateDirectory("$Root/disk")
    # Another folder, and a named volume.
    foreach ($case in @(@("$Root/disk:$pics", 'images'), @('files:/app/uploads', 'uploads'))) {
        $text = $case[1]
        Use-Fresh
        Set-ApiSetting "    volumes:`n      - $($case[0])"
        Invoke-Lc 'backup'; Assert-Exit 0 'backup'; Assert-Said "Not in it: $text."; Assert-NotSaid 'Archive is complete'
        Invoke-Lc 'update'; Assert-Exit 0 'update'; Assert-Said "Warning: $text will not be in the backup"; Assert-NotSaid 'Archive is complete'
        Invoke-Lc @('restore', $A, '--yes', '--allow-version-change'); Assert-Exit 0 'restore'
        Assert-Said "Warning: this restore does not put back $text."; Assert-Said "with the data from $A, but without $text"; Assert-NoJournal
    }
    # With the override file of the backup only what is used after the restore counts.
    $apart = Join-Path $H 'apart.zip'
    Invoke-Lc @('backup', $apart); Write-Text "$D/docker-compose.override.yml" "services: {}`n"
    Invoke-Lc @('restore', $apart, '--yes', '--use-backup-override'); Assert-Exit 0 'restore'; Assert-Said 'but without uploads'; Assert-Said 'Archive is complete: '
    # Killed when only the end is missing.
    Invoke-KilledAt 'Start-Imported' 'Remove-OldFile' 'before' @('restore', $apart, '--yes')
    Invoke-Lc @('restore', $apart, '--yes'); Assert-Exit 0 'go on'; Assert-Said 'but without uploads'
    # A folder below, with a name that Compose puts in quotes.
    foreach ($name in @('sub #1', [char]::ConvertFromUtf32(0x1F600))) {
        Use-Fresh
        Set-ApiSetting "    volumes:`n      - $Root/disk:/app/uploads/$name"
        Invoke-Lc 'backup'; Assert-Exit 0 'backup'; Assert-Said 'Not in it: uploads.'; Assert-NotSaid 'Archive is complete'
    }
    # Nobody can tell.
    Use-Fresh
    Invoke-Lc 'backup' @{ STUB_FAIL = '*folders.yml*' }; Assert-Exit 0 'not known'; Assert-Said 'It is not known'; Assert-NotSaid 'Archive is complete'
    # The normal setup, and the same folders written in another way.
    [void](New-Item -ItemType $(if ($OnWindows) { 'Junction' } else { 'SymbolicLink' }) -Path "$Root/link" -Value (Join-Path $D 'uploads'))
    foreach ($text in @('', "    volumes:`n      - $D/images:$pics`n      - $Root/link:/app/uploads")) {
        Use-Fresh
        Set-ApiSetting $text
        Invoke-Lc 'backup'; Assert-Said 'Archive is complete'; Assert-NotSaid 'Warning'; Assert-NotSaid 'Not in it'
        Invoke-Lc @('restore', $A, '--yes'); Assert-Exit 0 'restore'; Assert-NotSaid 'Warning: this'; Assert-NotSaid 'but without'
    }
}
$Tests.own_services = {
    Use-Fresh
    Add-Container '"id": "bot", "service": "bot"'
    foreach ($list in @(@('backup', $null), @('update', $null), @('restore', $A))) { Invoke-Lc @($list | Where-Object { $_ }); Assert-Exit 1 "$list asks" }
    Invoke-Lc @('backup', '--yes'); Assert-Exit 0; Assert-Said 'keep running: bot'
    Assert-True ((Get-RunningName) -match '\bbot\b') 'it keeps running'
}
$Tests.empty_target = {
    Use-Fresh
    $copy = Join-Path $H 'a.zip'
    Copy-Item -LiteralPath $A -Destination $copy
    Remove-Any @("$D/images", "$D/uploads"); Write-Text "$S/containers.json" '[]'
    Invoke-Lc @('restore', $copy, '--yes') @{ STUB_FAIL = 'docker volume*' }; Assert-Exit 1 'a Docker error is not empty'
    Invoke-Lc @('restore', $copy, '--yes'); Assert-Exit 0; Assert-Store 'A'
    Assert-Equal (Get-Newest 'pre-restore') '' 'no safety copy of nothing'
}

# ---------------------------------------------------------------- tests: recovery

$Tests.update = {
    Use-Fresh
    Invoke-Lc @('update', '--check'); Assert-Said "$Old -> $New"
    Invoke-Lc 'update'; Assert-Exit 0; Assert-Store 'B'; Assert-Version $New; Assert-NoJournal
    Invoke-Lc 'update'; Assert-Said 'up to date'
    Invoke-Lc @('update', '--pin-file', $OldPin); Assert-Exit 1 'older version'
}
# Killed while nothing was changed: every command puts the services back and does its own work.
$Tests.kill_before_changes = {
    foreach ($list in @(@('backup', '--yes'), @('update', '--yes'), @('restore', $A, '--yes'))) {
        foreach ($step in @('*mongodump*', '*compose*run*', 'move')) {
            Use-Fresh
            if ($step -eq 'move') { Invoke-KilledAt 'New-Archive' '[System.IO.File]::Move($zip, $Path)' 'before' $list } else { Invoke-Killed $step $list }
            Assert-Store 'B'
            Invoke-Lc 'start'; Assert-Exit 0 "start after $list"; Assert-Store 'B'; Assert-Version $Old; Assert-NoJournal
            Assert-Equal (Get-ChildItem -LiteralPath $D -Recurse -Force -Filter '.librechat-work*') '' 'leftovers'
        }
    }
}
$SwitchLines = @("Move-Over (InFolder 'docker-compose.yml')", 'Move-Over $nextPin', "Move-Over (InFolder 'pin.env.next')")
$Tests.kill_in_switch = {
    foreach ($line in $SwitchLines) {
        Use-Fresh
        Invoke-KilledAt 'Invoke-UpdateCommand' $line 'after' 'update'
        Assert-Equal (Get-Phase) 'update:switch' 'phase'
        foreach ($list in @(@('start', '--no-open'), @('restore', $A, '--yes'), @('backup', '--yes'))) { Invoke-Lc $list; Assert-Exit 1 "$list" }
        Assert-Equal (Get-RunningName) 'meilisearch mongodb vectordb' 'nothing was started'; Assert-NoStartByHand
        Invoke-Printed; Assert-Exit 1; Assert-Said "$Old is running again"; Assert-Store 'B'; Assert-Version $Old; Assert-NoJournal
    }
}
function Assert-NoStartByHand { Assert-True (-not (Test-Path -LiteralPath "$D/docker-compose.yml")) 'plain Docker Compose can start LibreChat' }
$Tests.missing_old_file = {
    Use-Fresh
    Invoke-KilledAt 'Invoke-UpdateCommand' $SwitchLines[2] 'after' 'update'
    [System.IO.File]::AppendAllText("$D/docker-compose.previous.yml", "# changed`n")
    Invoke-Lc 'update'; Assert-Exit 1 'changed old file'; Assert-Said "$Old is running again"; Assert-Store 'B'; Assert-Version $Old; Assert-NoJournal
    foreach ($file in @('pin.previous.env', 'docker-compose.previous.yml', 'BACKUP')) {
        Use-Fresh
        Invoke-KilledAt 'Invoke-UpdateCommand' $SwitchLines[2] 'after' 'update'
        Remove-Any $(if ($file -eq 'BACKUP') { Get-Newest 'pre-update' } else { "$D/$file" })
        Invoke-Lc 'update'; Assert-Exit 1 $file; Assert-Said "$Old is running again"; Assert-Store 'B'; Assert-Version $Old; Assert-NoJournal
        if ($file -eq 'BACKUP') { continue }
        Use-Fresh
        Invoke-KilledAt 'Invoke-UpdateCommand' $SwitchLines[2] 'after' 'update'
        Remove-Any @("$D/$file", (Get-Newest 'pre-update'))
        Invoke-Lc 'update'; Assert-Exit 1; Assert-Said 'Cannot go back'; Assert-Said $file; Assert-NotSaid 'is running again'
        Assert-Equal (Get-Phase) 'update:switch' 'still recorded'; Assert-Equal (Get-ApiVersion) '' 'nothing was started'; Assert-Store 'B'
    }
}
$Tests.kill_after_new_version_ready = {
    Use-Fresh
    Invoke-KilledAt 'Publish-ComposeFile' 'if (Test-File' 'before' 'update'
    Assert-Equal (Get-Phase) 'update:start' 'phase'
    Invoke-Lc 'start'; Invoke-Printed; Assert-Exit 0; Assert-Said "Updated LibreChat from $Old to $New"; Assert-Store 'B'; Assert-Version $New
    Use-Fresh
    Invoke-KilledAt 'Complete-Update' 'Remove-OldFile' 'before' 'update'
    Assert-Equal (Get-Phase) 'update:start' 'phase'
    Set-Data 'C'
    Invoke-Lc 'start'; Assert-Exit 1; Assert-Said 'To continue'
    Invoke-Printed; Assert-Exit 0; Assert-Said "Updated LibreChat from $Old to $New"; Assert-Said 'was kept'
    Assert-Store 'C'; Assert-Version $New; Assert-NoJournal; Assert-Equal (Get-ImportCount) $T.BaseImports 'nothing was imported'
}
$Tests.rollback = {
    Use-Fresh
    Write-Text "$S/sick" $New
    Invoke-Lc @('update', '--timeout', '1'); Assert-Exit 1; Assert-Said "LibreChat $Old is running"; Assert-Store 'B'; Assert-Version $Old; Assert-NoJournal
    Assert-True (Get-Newest "failed-update-$New") 'safety copy of the new version'
}
$Tests.rollback_without_space = {
    Use-Fresh
    Write-Text "$S/sick" $New
    Invoke-Killed '*compose* logs *' @('update', '--timeout', '1')
    Set-Data 'C'
    Invoke-Lc @('update', '--timeout', '1') @{ LIBRECHAT_BACKUP_MIN_FREE_MB = '999999999' }
    Assert-Exit 1; Assert-Said 'Not enough free disk space'; Assert-Store 'C'
    Invoke-Lc 'update' @{ STUB_FAIL = '*mongodump*' }; Assert-Equal (Get-Phase) 'update:rollback_save' 'failed copy'; Assert-Store 'C'
    Write-Text "$S/sick" ''
    Invoke-Printed; Assert-Exit 0 'printed command'; Assert-Store 'C'; Assert-Version $New
}
# Every step of the import, by Docker command or by the line that moves the second folder.
$ImportSteps = @('*mongorestore*', '*psql*', '*run*-xzf*', 'files')
function Invoke-KilledInImport {
    param([string]$Step, [string[]]$Arguments)
    if ($Step -eq 'files') { Invoke-KilledAt 'Import-Archive' 'Get-ChildItem -LiteralPath $new -Force' 'before' $Arguments '$dir -eq ''uploads''' } else { Invoke-Killed $Step $Arguments }
}
$Tests.kill_in_rollback = {
    foreach ($step in $ImportSteps) {
        Use-Fresh
        Write-Text "$S/sick" $New
        Invoke-Killed '*compose* logs *' @('update', '--timeout', '1')
        Set-Data 'C'
        Invoke-KilledInImport $step @('update', '--timeout', '1')
        Assert-Equal (Get-Phase) 'update:rollback_import' 'phase'; Assert-Equal (Get-ApiVersion) '' 'the app is stopped'
        $safety = Get-Value $Journal 'SAFETY_BACKUP'
        Invoke-Lc 'backup'; Assert-Exit 1; Assert-Said $safety
        Invoke-KilledInImport $step @('update', '--timeout', '1')
        Assert-Equal (Get-Value $Journal 'SAFETY_BACKUP') $safety 'first safety copy'
        Invoke-Lc 'update'; Assert-Exit 1; Assert-Said "LibreChat $Old is running"; Assert-Store 'B'; Assert-Version $Old; Assert-NoJournal
        Write-Text "$S/sick" ''
        Invoke-Lc @('restore', $safety, '--yes', '--allow-version-change'); Assert-Exit 0; Assert-Store 'C'; Assert-Version $New
    }
}
$Tests.kill_after_rollback_ready = {
    Use-Fresh
    Write-Text "$S/sick" $New
    Invoke-KilledAt 'Start-Imported' 'Remove-OldFile' 'before' @('update', '--timeout', '1')
    Assert-Equal (Get-Phase) 'update:rollback_start' 'phase'
    Set-Data 'C'
    $before = Get-ImportCount
    Invoke-Lc 'start'
    Invoke-Printed; Assert-Exit 1; Assert-Said "LibreChat $Old is running"; Assert-Store 'C'; Assert-Version $Old; Assert-NoJournal
    Assert-Equal (Get-ImportCount) $before 'nothing was imported'
}
$Tests.kill_in_restore = {
    foreach ($step in (@('docker compose*up -d mongodb*') + $ImportSteps)) {
        Use-Fresh
        Invoke-KilledInImport $step @('restore', $A, '--yes')
        Assert-Equal (Get-Phase) 'restore:import' 'phase'
        $safety = Get-Value $Journal 'SAFETY_BACKUP'; $sum = Get-Sha $A
        Assert-Equal @((Get-Value $Journal 'ORIG_RUNNING') -split ' ').Count 6 'services from before'
        foreach ($name in @('start', 'update', 'backup')) { Invoke-Lc $name; Assert-Exit 1 $name; Assert-Said $safety }
        Assert-Equal (Get-ApiVersion) '' 'the app is stopped'; Assert-NoStartByHand
        Invoke-Lc 'repair'; Assert-Exit 1 'repair'; Assert-Said 'To continue'
        Invoke-KilledInImport $step @('restore', $A, '--yes')
        Invoke-Lc @('restore', $A, '--yes') @{ STUB_FAIL = '*mongorestore*' }; Assert-Exit 1 'failed retry'
        Assert-Equal (Get-Value $Journal 'SAFETY_BACKUP') $safety 'first safety copy'
        Assert-Equal (Get-Sha $A) $sum 'the archive is unchanged'
        Invoke-Printed; Assert-Exit 0 'printed command'; Assert-Store 'A'; Assert-Version $Old; Assert-NoJournal
        Invoke-Lc @('restore', $safety, '--yes'); Assert-Store 'B'
    }
}
$Tests.kill_after_restored_version_ready = {
    Use-Fresh
    Invoke-KilledAt 'Start-Imported' 'Remove-OldFile' 'before' @('restore', $A, '--yes')
    Assert-Equal (Get-Phase) 'restore:start' 'phase'
    Set-Data 'C'
    $before = Get-ImportCount
    Invoke-Lc 'update'; Assert-Exit 1
    Move-Item -LiteralPath $A -Destination "$A.gone"
    Invoke-Printed; Assert-Exit 0 'printed command'; Assert-Store 'C'; Assert-Version $Old; Assert-NoJournal
    Assert-Equal (Get-ImportCount) $before 'nothing was imported'
    Move-Item -LiteralPath "$A.gone" -Destination $A
    Invoke-Lc @('restore', $A, '--yes'); Assert-Store 'A'
    Invoke-Lc @('restore', (Get-Newest 'pre-restore'), '--yes'); Assert-Store 'C'
}
$Tests.new_restore_during_update = {
    Use-Fresh
    Write-Text "$S/sick" $New
    Invoke-Killed '*compose* logs *' @('update', '--timeout', '1')
    Set-Data 'C'
    Invoke-Killed '*mongodump*' @('restore', $A, '--yes', '--allow-version-change')
    Assert-Equal (Get-Phase) 'update:start' 'the update stays recorded until the copy is complete'
    Invoke-Lc @('restore', $A, '--yes', '--allow-version-change'); Assert-Exit 0; Assert-Store 'A'; Assert-Version $Old
    Write-Text "$S/sick" ''
    Invoke-Lc @('restore', (Get-Newest 'pre-restore'), '--yes', '--allow-version-change'); Assert-Store 'C'; Assert-Version $New
}
$Tests.archive_gone = {
    Use-Fresh
    Invoke-Killed '*psql*' @('restore', $A, '--yes')
    Remove-Any $A
    Invoke-Lc 'start'; Assert-Said "The archive $A is gone"; Assert-Said "brings back LibreChat $Old"
    Invoke-Printed; Assert-Exit 0 'printed command'; Assert-Store 'B'; Assert-Version $Old; Assert-NoJournal
}
$Tests.safety_copy_damaged = {
    Use-Fresh
    Invoke-Killed '*psql*' @('restore', $A, '--yes')
    Write-Text (Get-Value $Journal 'SAFETY_BACKUP') 'broken'
    $before = Get-Store
    Invoke-Lc @('restore', $A, '--yes'); Assert-Exit 1; Assert-Said 'missing or damaged'; Assert-Equal (Get-Store) $before 'unchanged'
    Assert-Equal (Get-Phase) 'restore:import' 'still recorded'
    Invoke-Printed; Assert-Exit 0 'without the safety copy'; Assert-Store 'A'
}
$Tests.started_by_hand = {
    Use-Fresh
    $keep = Read-Text "$S/containers.json"
    Invoke-Killed '*psql*' @('restore', $A, '--yes')
    Write-Text "$S/containers.json" $keep
    Set-Data 'C'
    Invoke-Lc @('restore', $A, '--yes'); Assert-Exit 1 'refused'; Assert-Said 'started by hand'; Assert-Said 'docker rm -f cid-api'; Assert-Store 'C'
    Assert-Equal (Get-Phase) 'restore:import' 'still recorded'
    Write-Text "$S/containers.json" '[]'
    Invoke-Lc @('restore', $A, '--yes'); Assert-Exit 0; Assert-Store 'A'
    Use-Fresh
    Invoke-Lc @('restore', $A, '--yes') @{ STUB_HAND = '*mongodump*' }; Assert-Exit 1 'started during the copy'; Assert-Said 'started by hand'; Assert-Store 'B'; Assert-NoJournal
    foreach ($command in @('backup', 'update')) {
        Use-Fresh
        Invoke-Lc @($command) @{ STUB_HAND = '*mongodump*' }; Assert-Exit 1 "started during $command"; Assert-Said 'started by hand'; Assert-Store 'B'; Assert-NoJournal; Assert-Version $Old
        Assert-Equal ((Get-ChildItem -LiteralPath "$D/backups").Name -join ' ') 'a.zip' 'no archive with mixed data is left'
        Invoke-Lc @($command); Assert-Exit 0 "$command again"
    }
    foreach ($list in @(@('backup'), @('update'), @('restore', $A, '--yes'))) {
        Use-Fresh
        Invoke-Lc $list @{ STUB_RUN = '*mongodump*' }; Assert-Exit 1 "own command during $($list[0])"; Assert-Said 'docker stop chat-api-run-1'; Assert-Store 'B'; Assert-NoJournal
        Assert-Equal (Get-Value "$D/pin.env" 'RELEASE_VERSION') $Old 'version'
        Assert-Equal ((Get-ChildItem -LiteralPath "$D/backups").Name -join ' ') 'a.zip' 'no archive with mixed data is left'
        Assert-Equal (Get-RunningName) ($All -replace ' api ', ' api api ') 'LibreChat runs again'
    }
    # Started right after the stop, before the state of the writers was noted. Then the same with LibreChat stopped before.
    foreach ($list in @(@('backup'), @('update'), @('restore', $A, '--yes'))) {
        $name = $list[0]
        Use-Fresh
        Invoke-Lc $list @{ STUB_HAND = 'docker stop *' }; Assert-Exit 1 "started right after the stop: $name"; Assert-Said 'started by hand'; Assert-NotSaid 'Archive is complete: '
        Assert-Store 'B'; Assert-NoJournal; Assert-Version $Old; Assert-Equal (Get-RunningName) $All 'everything runs again'
        Assert-Equal ((Get-ChildItem -LiteralPath "$D/backups").Name -join ' ') 'a.zip' 'no archive with mixed data is left'
        Invoke-Lc 'stop'
        Invoke-Lc $list @{ STUB_HAND = 'docker ps -q *service=rag_api' }; Assert-Exit 1 "stopped before: $name"; Assert-Said 'started by hand'; Assert-NotSaid 'Archive is complete: '
        Assert-Said 'Running now: api.'; Assert-Store 'B'; Assert-NoJournal; Assert-Equal (Get-RunningName) 'api' 'what the user started is left alone'
        Assert-Equal ((Get-ChildItem -LiteralPath "$D/backups").Name -join ' ') 'a.zip' 'no archive with mixed data is left'
        Invoke-Lc $list; Assert-Exit 0 "$name again"
    }
    Use-Fresh
    Write-Text "$S/sick" $New
    Invoke-Killed '*compose* logs *' @('update', '--timeout', '1')
    Set-Data 'C'
    Invoke-Lc @('update', '--timeout', '1') @{ STUB_HAND = 'docker stop *' }; Assert-Exit 1 'started before the copy of a rollback'; Assert-Said 'started by hand'; Assert-NotSaid 'Archive is complete: '
    Assert-Store 'C'; Assert-Equal (Get-Phase) 'update:rollback_save' 'still recorded'
    Invoke-Printed; Assert-Exit 1 'printed command'; Assert-Store 'B'; Assert-Version $Old; Assert-NoJournal
    # LibreChat was stopped before: what the user started keeps its databases.
    foreach ($how in @('STUB_HAND', 'STUB_RUN')) {
        Use-Fresh; Invoke-Lc 'stop'
        Invoke-Lc 'backup' @{ $how = '*mongodump*' }; Assert-Exit 1 'refused'; Assert-NoJournal; Assert-Said 'Running now: '; Assert-Said 'mongodb vectordb.'
        Assert-Equal (Get-RunningName) 'api mongodb vectordb' 'the databases stay'
    }
}
$Tests.database_does_not_stop = {
    Use-Fresh
    Invoke-Killed '*psql*' @('restore', $A, '--yes')
    Invoke-Lc @('restore', $A, '--yes') @{ STUB_FAIL = 'docker stop*' }; Assert-Exit 1; Assert-Said 'Could not stop'; Assert-Equal (Get-Phase) 'restore:import' 'still recorded'
    Invoke-Lc @('restore', $A, '--yes'); Assert-Store 'A'
}
$Tests.changed_files_and_restore = {
    foreach ($how in @('comment', 'port', 'docker-compose.yml', '.env', 'pin.env', 'empty')) {
        Use-Fresh
        switch ($how) {
            'comment' { [System.IO.File]::AppendAllText("$D/docker-compose.yml", "# note`n") }
            'empty' { [System.IO.File]::WriteAllText("$D/pin.env", '') }
            'port' { Edit-Text "$D/docker-compose.yml" '3080' '4999' }
            default { Remove-Any "$D/$how"; Copy-Item -LiteralPath $A -Destination "$D/backups/pre-restore-x.zip" } # not offered: it may hold other keys
        }
        Write-Text "$S/docker.log" ''
        Invoke-Lc @('restore', $A, '--yes'); Assert-Exit 1 "${how}: refused"; Assert-Said 'Nothing was changed'; Assert-Store 'B'; Assert-NoJournal
        Assert-True (-not ((Read-Text "$S/docker.log") -match 'docker (stop|rm)|compose.* (up|exec|run) ')) "${how}: nothing was stopped"
        Assert-NotSaid 'pre-restore'; Invoke-Printed; Assert-Exit 0 "${how}: repair"; Assert-Store 'B'
        Invoke-Lc @('restore', $A, '--yes'); Assert-Exit 0 "${how}: restore after the repair"; Assert-Store 'A'
        Invoke-Lc @('restore', (Get-Newest 'pre-restore'), '--yes'); Assert-Store 'B'
    }
}
$Tests.right_keys_for_repair = { # the printed backup must hold the keys of the data that is installed now
    Use-Fresh
    $x = Join-Path $Root 'x.zip'; $key = 'f' * 64
    New-Repack $x { param($Dir) Edit-Text "$Dir/env" '^CREDS_KEY=.*$' "CREDS_KEY=$('f' * 64)" }
    Invoke-Lc @('restore', $x, '--yes'); Assert-Exit 0
    Remove-Any "$D/.env"
    Invoke-Lc 'start'; Assert-Said 'holds the keys'; Invoke-Printed; Assert-Exit 0 'repair'; Assert-Equal (Get-Value "$D/.env" 'CREDS_KEY') $key 'key after the repair'
    Remove-Any @("$D/.env", $x)
    Invoke-Lc 'start'; Assert-Said 'your-backup.zip'
}
$Tests.env_lost_in_switch = {
    foreach ($how in @('gone', 'project')) {
        Use-Fresh
        $key = Get-Value "$D/.env" 'CREDS_KEY'
        Invoke-KilledAt 'Invoke-UpdateCommand' $SwitchLines[2] 'after' 'update'
        if ($how -eq 'gone') { Remove-Any "$D/.env" } else { Edit-Text "$D/.env" '^COMPOSE_PROJECT_NAME=.*$' 'COMPOSE_PROJECT_NAME=x' }
        Invoke-Lc 'update'; Assert-Exit 1 $how; Assert-Said "$Old is running again"; Assert-Store 'B'; Assert-Version $Old; Assert-NoJournal
        Assert-Equal (Get-Value "$D/.env" 'CREDS_KEY') $key 'key'
    }
}
$Tests.unknown_journal = {
    $changes = @(@('^JOURNAL_SCHEMA=.*$', 'JOURNAL_SCHEMA=1'), @('^PHASE=.*$', 'PHASE=later'), @('^ORIG_RUNNING=.*\n', ''), @('^SAFETY_SHA256=.*$', 'SAFETY_SHA256='), @('^JOURNAL_END.*\n', ''))
    foreach ($change in $changes) {
        Use-Fresh
        Invoke-Killed '*psql*' @('restore', $A, '--yes')
        Edit-Text $Journal $change[0] $change[1]
        $kept = Read-Text $Journal; $before = Get-Store
        foreach ($list in @(@('start', '--no-open'), @('update', '--yes'), @('backup', '--yes'), @('repair'), @('restore', $A, '--yes'))) {
            Invoke-Lc $list; Assert-Exit 1 "$change $list"; Assert-Said 'does not understand'; Assert-Said 'install.ps1'
        }
        Assert-Equal (Read-Text $Journal) $kept 'kept'; Assert-Equal (Get-Store) $before 'data unchanged'
    }
}
$Tests.stop_during_work = {
    Use-Fresh
    Invoke-Killed '*mongodump*' @('backup', '--yes')
    Invoke-Lc 'stop'; Assert-Exit 0; Assert-Equal (Get-RunningName) '' 'everything is stopped'; Assert-NoJournal
    Invoke-Lc 'start'; Assert-Store 'B'
    Invoke-Killed '*psql*' @('restore', $A, '--yes')
    Invoke-Lc 'stop'; Assert-Equal (Get-Phase) 'restore:import' 'still recorded'; Assert-Said 'To continue'
}
$Tests.two_at_once = {
    Use-Fresh
    $lock = [System.IO.File]::Open("$D/.librechat.lock", 'OpenOrCreate', 'ReadWrite', $(if ($OnWindows) { 'Read' } else { 'None' }))
    try { Invoke-Lc 'backup' } finally { $lock.Dispose() }
    Assert-Exit 1; Assert-Said 'Another LibreChat command is running'
}

# ---------------------------------------------------------------- tests: what is ours and what is not

$Tests.only_own_files_are_deleted = {
    Use-Fresh
    $mine = @('notes.tmp.2026', 'list.download.7', '.env.tmp.1', '.librechat-work.abcdef01/x')
    [void][System.IO.Directory]::CreateDirectory("$D/.librechat-work.abcdef01")
    foreach ($f in $mine) { Write-Text "$D/$f" 'mine' }
    foreach ($name in @('stop', 'start', 'backup')) { Invoke-Lc $name; Assert-Exit 0 $name }
    foreach ($f in $mine) { Assert-True (Test-Path -LiteralPath "$D/$f") "$f is gone" }
    $out = Join-Path $H 'out'
    Invoke-Killed '*pg_dump*' @('backup', (Join-Path $out 'x.zip'))
    Assert-Equal @(Get-ChildItem -LiteralPath $out -Force).Count 1 'the killed command left its folder'
    Invoke-Lc 'start'; Assert-Equal @(Get-ChildItem -LiteralPath $out -Force).Count 0 'the next command removes it'
    Reset-State
    [void][System.IO.Directory]::CreateDirectory($Commands)
    Write-Text "$Commands/librechat-command.ps1" 'echo other'
    Invoke-Installer @('-PinFile', $NewPin); Assert-Exit 1 'the second file belongs to another program'
    Assert-Equal (Read-Text "$Commands/librechat-command.ps1") 'echo other' 'it is untouched'
    Assert-True (-not (Test-Path -LiteralPath "$Commands/librechat.cmd")) 'librechat.cmd was written'
}
$Tests.restore_keeps_a_copy_of_the_settings = {
    Use-Fresh
    $x = Join-Path $Root 'x.zip'
    $names = @('.env', 'docker-compose.override.yml', 'librechat.yaml')
    New-Repack $x { param($Dir) Write-Text "$Dir/docker-compose.override.yml" "services: {}`n"; Write-Text "$Dir/librechat.yaml" "version: 1`n" }
    Clear-Container; Remove-Any @("$D/images", "$D/uploads")
    foreach ($f in $names) { [System.IO.File]::AppendAllText("$D/$f", "# CONFIG_SENTINEL`n") }
    Write-Text "$S/docker.log" ''
    Invoke-Lc @('restore', $x, '--yes', '--use-backup-override'); Assert-Exit 0; Assert-Store 'A'
    Assert-True (-not (Read-Text "$D/.env").Contains('CONFIG_SENTINEL')) 'the archive replaced .env'
    $copy = if ($T.Out -match '(?m)^Copy of your settings from before: (.+?)\r?$') { $Matches[1] } else { "$Root/none" }
    foreach ($f in $names) { Assert-True ((Test-Path -LiteralPath "$copy/$f") -and (Read-Text "$copy/$f").Contains('CONFIG_SENTINEL')) "$f is in the copy" }
    if (-not $OnWindows -and (Test-Path -LiteralPath $copy)) { Assert-Equal (Get-Mode @($copy, "$copy/.env")) '700 600' 'modes of the copy' }
    Assert-True (-not ((Read-Text "$S/docker.log") -match 'mongodump|pg_dump')) 'a database was started for it'
    Use-Fresh
    Clear-Container; Remove-Any @("$D/images", "$D/uploads")
    Copy-Item -LiteralPath $A -Destination "$H/a.zip"; Remove-Any "$D/backups"; Write-Text "$D/backups" 'x'
    [System.IO.File]::AppendAllText("$D/.env", "# CONFIG_SENTINEL`n")
    Invoke-Lc @('restore', "$H/a.zip", '--yes'); Assert-Exit 1 'no copy, no restore'; Assert-True (Read-Text "$D/.env").Contains('CONFIG_SENTINEL') '.env is untouched'
}
$Tests.containers_of_the_user = {
    foreach ($job in @('', '0')) { foreach ($list in @(@('restore', $A, '--yes'), @('backup', '--yes'), @('update', '--yes'))) {
        Use-Fresh
        Add-Container "`"id`": `"manual`", `"service`": `"api`", `"name`": `"chat-api-run-1`", `"oneoff`": `"True`", `"job`": `"$job`""
        Write-Text "$S/docker.log" ''
        Invoke-Lc $list; Assert-Exit 1 "$list, label '$job'"; Assert-Said 'docker stop chat-api-run-1'; Assert-Store 'B'; Assert-NoJournal
        Assert-Equal (Get-ChangeCount) 0 "${list}: containers were changed"
    } }
    Edit-Text "$S/containers.json" '"running": true, "id": "manual"' '"running": false, "id": "manual"'
    Add-Container '"id": "bot", "service": "bot", "job": "1"'
    Invoke-Lc @('restore', $A, '--yes'); Assert-Exit 0 'a finished one is no problem'; Assert-True (Read-Text "$S/containers.json").Contains('manual') 'it was removed'
    Assert-True (Read-Text "$S/containers.json").Contains('"id": "bot"') 'a service with our label was removed'
    Use-Fresh
    Invoke-Killed '*run*-xzf*' @('restore', $A, '--yes') 'during'
    Assert-True (Read-Text "$S/containers.json").Contains('"id": "run-') 'the killed command left its container'
    Invoke-Lc @('restore', $A, '--yes'); Assert-Exit 0; Assert-Store 'A'
    Assert-True (-not (Read-Text "$S/containers.json").Contains('"id": "run-')) 'our own container stays'
}
$Tests.stop_only_known_services = {
    Use-Fresh
    Write-Text "$D/docker-compose.override.yml" "services:`n  bot:`n    image: b`n"
    Add-Container '"id": "bot", "service": "bot"'
    Add-Container '"id": "old", "service": "removed-long-ago"'
    Add-Container '"id": "manual", "service": "api", "name": "chat-api-run-1", "oneoff": "True"'
    Invoke-Lc 'stop'; Assert-Exit 0; Assert-Equal (Get-RunningName) 'api removed-long-ago' 'what still runs'; Assert-Said 'chat-api-run-1'
    Invoke-Lc 'help'; Assert-Said 'your override file'
}
$Tests.repair_takes_only_the_recorded_backup = {
    Use-Fresh
    $x = Join-Path $Root 'x.zip'
    New-Repack $x { param($Dir) Edit-Text "$Dir/env" '^CREDS_KEY=.*$' "CREDS_KEY=$('0' * 64)" }
    Copy-Item -LiteralPath $A -Destination "$Root/a" -Force; Copy-Item -LiteralPath $x -Destination $A -Force
    Remove-Any "$D/.env"
    Invoke-Lc 'start'; Assert-NotSaid $A
    Invoke-Lc @('repair', '--from', $A); Assert-Exit 1 'another file in the place of the backup'; Assert-True (-not (Test-Path -LiteralPath "$D/.env")) '.env was written'
    Copy-Item -LiteralPath "$Root/a" -Destination $A -Force
    Invoke-Lc @('repair', '--from', $x); Assert-Exit 1 'the recorded backup is still there'; Assert-Said $A; Assert-True (-not (Test-Path -LiteralPath "$D/.env")) '.env was written'
    Invoke-Lc 'start'; Invoke-Printed; Assert-Exit 0 'the recorded one'
    Use-Fresh
    Remove-Any @("$D/pin.env", "$D/.env"); Clear-Container
    Invoke-Lc @('repair', '--from', $A); Assert-Exit 1 'no container shows the version'; Assert-Said 'pin.env'
    foreach ($f in @('pin.env', '.env')) { Assert-True (-not (Test-Path -LiteralPath "$D/$f")) "$f was written" }
}
$Tests.damaged_safety_copy_is_never_offered = {
    Use-Fresh
    Invoke-Killed '*psql*' @('restore', $A, '--yes')
    $safety = Get-Value $Journal 'SAFETY_BACKUP'; Write-Text $safety 'broken'
    Invoke-Lc 'start'; Assert-Said 'is missing or damaged'; Assert-NotSaid 'Safety copy of the data'
    Invoke-Lc @('restore', $A, '--yes'); Invoke-Printed; Assert-Exit 0 'without the safety copy'; Assert-NotSaid "restore $safety"; Assert-Said 'is missing or damaged'
    Use-Fresh
    Invoke-KilledAt 'Start-Imported' 'Remove-OldFile' 'before' @('restore', $A, '--yes')
    $safety = Get-Value $Journal 'SAFETY_BACKUP'; Write-Text $safety 'broken'
    Invoke-Lc 'update'; Invoke-Printed; Assert-Exit 0 'start only'; Assert-NotSaid "restore $safety"; Assert-Said 'is missing or damaged'
}
$Tests.version_and_status_tell_the_truth = {
    Use-Fresh
    Invoke-KilledAt 'Invoke-UpdateCommand' $SwitchLines[2] 'after' 'update'
    Invoke-Lc 'version'; Assert-Exit 1 'version'; Assert-Said 'Unfinished update'; Assert-Said 'To continue, run:'; Assert-NotSaid 'was started'
    Assert-True ($T.Out -notmatch "(?m)^$New\r?$") 'a bare version'
    Invoke-Lc 'status'; Assert-NotSaid "Installed:   $New"; Assert-Said 'Running:     nothing'
    Invoke-Lc 'version'; Invoke-Printed; Assert-Said "$Old is running again"; Assert-Version $Old
    Use-Fresh
    Invoke-Killed '*compose* up -d' 'update'
    Assert-Equal (Get-Phase) 'update:start' 'phase'
    Invoke-Lc 'version'; Assert-Exit 1 'version'; Assert-NotSaid 'was started'
    Invoke-Lc 'update'; Assert-NotSaid 'was started'; Assert-Exit 0 'update'
    Invoke-Lc 'stop'; Invoke-Lc 'status'; Assert-Said "Installed:   $New"; Assert-Said 'Running:     nothing'
    Use-Fresh
    Write-Text "$S/sick" $New
    Invoke-Killed '*compose* logs *' @('update', '--timeout', '1')
    Invoke-Lc 'status'; Assert-Exit 0 'status'; Assert-NotSaid "Running:     $New"; Assert-Said "a container of $New is up, but LibreChat does not answer"; Assert-Said 'Unfinished update'
    Use-Fresh
    Write-Text "$S/sick" $Old
    Invoke-Lc 'status'; Assert-Exit 0 'status'; Assert-Said "Installed:   $Old"; Assert-NotSaid "Running:     $Old"; Assert-Said "a container of $Old is up, but LibreChat does not answer"
    Write-Text "$S/sick" ''; Edit-Text "$S/containers.json" "librechat:$Old" 'librechat:v0.0.1'
    Invoke-Lc 'status'; Assert-Exit 0 'status'; Assert-NotSaid 'Running:     v0.0.1'; Assert-Said 'a container of v0.0.1 answers'; Assert-Said 'does not match the pinned image'
}
$Tests.readers_change_nothing = {
    $readers = @(@('version', $null), @('status', $null), @('logs', $null), @('doctor', $null), @('help', $null), @('update', '--check'))
    foreach ($at in @(@('*mongodump*', 'backup'), @('*psql*', 'restore', $A, '--yes'))) {
        Use-Fresh
        Invoke-Killed $at[0] $at[1..($at.Count - 1)]
        $before = Get-Tree $D
        foreach ($list in $readers) { Invoke-Lc @($list | Where-Object { $_ }); $now = Get-Tree $D; Assert-True ($now -ceq $before) "$list changed: $(@(Compare-Object ($before -split "`n") ($now -split "`n") | ForEach-Object { "$($_.SideIndicator) $($_.InputObject)" }) -join '; ')" }
    }
    foreach ($list in $readers) {
        Use-Fresh
        Invoke-Lc 'backup' @{ STUB_DURING = '*mongodump*'; STUB_DURING_RUN = "`"$Shell`" -NoProfile -ExecutionPolicy Bypass -File `"$Commands/librechat-command.ps1`" $list" }
        Assert-Exit 0 "backup while $list runs"
    }
}
$Tests.copied_folder = {
    Use-Fresh
    $copy = Join-Path $H 'copy'
    Copy-Item -LiteralPath $D -Destination $copy -Recurse -Force
    Write-Text "$S/docker.log" ''
    foreach ($list in @(@('stop', $null), @('start', '--no-open'), @('backup', '--yes'), @('update', '--yes'), @('repair', $null), @('restore', $A, '--yes'))) {
        Invoke-Lc (@($list | Where-Object { $_ }) + @('--dir', $copy)); Assert-Exit 1 "$list in the copy"; Assert-Said "is a copy of $D"
    }
    Invoke-Shell @('-File', $Script, '-Dir', $copy, '-BinDir', (Join-Path $H 'bin2'), '-NonInteractive'); Assert-Exit 1 'installer in the copy'; Assert-Said "is a copy of $D"
    Assert-Equal (Get-RunningName) $All 'the original runs'; Assert-Equal (Get-ChangeCount) 0 'containers were changed'
    Invoke-Lc @('doctor', '--dir', $copy); Assert-Said "is a copy of $D"
    Clear-Container
    Invoke-Lc @('start', '--no-open', '--dir', $copy); Assert-Exit 1 'also without containers'
}
$Tests.refused_copy_deletes_nothing = {
    $copy = Join-Path $H 'copy'; $out = Join-Path $H 'outside'; $place = Join-Path $H 'moved'
    # The lock file is part of it: its records have to stay.
    $both = { (Get-ChildItem -LiteralPath $out -Recurse -Force | ForEach-Object { $_.FullName }) -join '+'; (@(Get-ChildItem -LiteralPath $copy -Recurse -Force -File | Sort-Object FullName | ForEach-Object { "$($_.FullName) $(Get-Sha $_.FullName)" }) -join '+') }
    Use-Fresh
    [void][System.IO.Directory]::CreateDirectory($out)
    Invoke-Killed '*pg_dump*' @('backup', "$out/x.zip")
    $work = "$(Get-ChildItem -LiteralPath $out -Force | ForEach-Object { $_.FullName })"
    Assert-True ($work -match '\.librechat-work\.') 'work of the killed backup'
    Copy-Item -LiteralPath $D -Destination $copy -Recurse -Force
    $before = "$(& $both)"
    foreach ($list in @(@('stop', $null), @('start', '--no-open'), @('backup', '--yes'), @('update', '--yes'), @('repair', $null), @('restore', $A, '--yes'))) {
        Invoke-Lc (@($list | Where-Object { $_ }) + @('--dir', $copy)); Assert-Exit 1 "$list in the copy"; Assert-Said "is a copy of $D"
        Assert-Equal "$(& $both)" $before "$list in the copy changed something"
    }
    Invoke-Shell @('-File', $Script, '-Dir', $copy, '-BinDir', (Join-Path $H 'bin2'), '-NonInteractive'); Assert-Said "is a copy of $D"; Assert-Equal "$(& $both)" $before 'the installer in the copy changed something'
    Invoke-Lc @('stop', '--dir', $copy) @{ STUB_FAIL = '*working_dir*' }; Assert-Said 'Could not ask Docker'; Assert-Equal "$(& $both)" $before 'Docker could not be asked'
    Invoke-Lc @('stop', '--dir', $copy) @{ STUB_KILL = '*working_dir*'; STUB_INSTALL = $copy }
    Invoke-Lc @('stop', '--dir', $copy); Assert-True (Read-Text "$copy/.librechat.lock").Contains($work) 'a killed command in the copy lost the records'
    Move-Item -LiteralPath $D -Destination $place; Remove-Any $copy
    Invoke-Lc @('stop', '--dir', $place); Assert-Exit 0 'the moved original'
    Assert-Equal @(Get-ChildItem -LiteralPath $out -Force).Count 0 'it removes its own old work'
    Use-Fresh
    [void][System.IO.Directory]::CreateDirectory($out)
    # The copy is made and used while the backup of the original runs.
    $hook = Join-Path $Root 'hook.ps1'
    $how = if ($OnWindows) { "Copy-Item -LiteralPath '$D' -Destination '$copy' -Recurse -Force" } else { "& cp -Rp '$D' '$copy'" } # Copy-Item leaves out a locked file here
    Write-Text $hook "$how`n& '$Shell' -NoProfile -ExecutionPolicy Bypass -File '$Commands/librechat-command.ps1' stop --dir '$copy' *> '$Root/during'`n"
    Invoke-Lc @('backup', "$out/x.zip") @{ STUB_DURING = '*pg_dump*'; STUB_DURING_RUN = "`"$Shell`" -NoProfile -ExecutionPolicy Bypass -File `"$hook`"" }
    Assert-Exit 0 'the backup in the original'; Assert-True (Test-Path -LiteralPath "$out/x.zip") 'its archive'
    # PowerShell 5.1 breaks this text at the width of the window.
    Assert-True ((Read-Text "$Root/during") -replace '\s').Contains("is a copy of $D" -replace '\s') "stop in the copy (it said: $(Read-Text "$Root/during"))"
}
$Tests.moved_folder = {
    $place = Join-Path $H 'new place'
    Use-Fresh
    Invoke-Killed '*psql*' @('restore', $A, '--yes')
    Move-Item -LiteralPath $D -Destination $place
    Invoke-Lc @('start', '--dir', $place); Set-Launcher; Assert-Said 'was moved'; Assert-NotSaid (Join-Path $D 'backups')
    Invoke-Printed; Assert-Exit 0 'printed command'; Assert-Equal "$(Read-Text "$S/live-mongo")".Trim() 'A' 'restored'
    Invoke-Lc 'version'; Assert-Equal $T.Out.Trim() $Old 'the command knows the new folder'
    Remove-Any "$place/.env"; Invoke-Lc 'start'; Assert-Said (Join-Path $place 'backups'); Invoke-Printed; Assert-Exit 0 'repair with the corrected path'
    Use-Fresh; Invoke-Lc 'stop'
    Move-Item -LiteralPath $D -Destination $place
    Invoke-Lc @('backup', '--dir', $place); Assert-Exit 0 'backup of a moved install'; Assert-Equal (Get-RunningName) '' 'it was stopped before'
    Invoke-Lc 'start'; Invoke-Lc 'start'; Assert-NotSaid 'was moved'; Assert-Version $Old
}
$Tests.backup_before_the_update_is_gone = {
    Use-Fresh
    Write-Text "$S/sick" $New
    Invoke-Killed '*compose* logs *' @('update', '--timeout', '1')
    Set-Data 'C'
    $before = Get-Newest 'pre-update'; Move-Item -LiteralPath $before -Destination "$Root/pre" -Force
    Invoke-Lc @('update', '--timeout', '1'); Assert-Exit 1 'update'; Assert-Said $before; Assert-Store 'C'; Assert-NoJournal
    Assert-True (Get-Newest 'failed-update') 'safety copy of the current data'
    Assert-Said $A; Invoke-Printed; Assert-Exit 0 'the other backup'; Assert-Store 'A'; Assert-Version $Old
    Write-Text "$S/sick" ''
    if (Get-Newest 'failed-update') { Invoke-Lc @('restore', (Get-Newest 'failed-update'), '--yes', '--allow-version-change'); Assert-Store 'C' }
    Use-Fresh
    Write-Text "$S/sick" $New
    Invoke-Killed '*compose* logs *' @('update', '--timeout', '1')
    Set-Data 'C'
    Write-Text (Get-Newest 'pre-update') 'broken'; Remove-Any $A
    Invoke-Lc @('update', '--timeout', '1'); Assert-Exit 1 'update without any backup'; Assert-Said 'missing or damaged'; Assert-Store 'C'; Assert-NoJournal
    Write-Text "$S/sick" ''
    Invoke-Printed; Assert-Exit 0 'the way out'; Assert-Store 'C'; Assert-Version $New
}
$Tests.every_account_with_write_rights = {
    $found = [regex]::Match((Read-Text $Script), '(?ms)^function Find-OtherWriter \{.*?^\}')
    if (-not $found.Success) { Write-Bad 'only the broad groups are checked'; return }
    . ([scriptblock]::Create($found.Value))
    $rule = { param($Sid, $Rights, $Kind = 'Allow') [PSCustomObject]@{ AccessControlType = $Kind; FileSystemRights = $Rights; IdentityReference = [PSCustomObject]@{ Value = $Sid } } }
    $other = 'S-1-5-21-1-2-3-1002'; $me = 'S-1-5-21-1-2-3-1001'
    $fine = @((& $rule $me 0x1F01FF), (& $rule 'S-1-5-18' 0x1F01FF), (& $rule 'S-1-5-32-544' 0x1F01FF), (& $rule 'S-1-3-0' 0x10000000), (& $rule $other 0x1200A9), (& $rule $other 0x2 'Deny'))
    Assert-Equal (Find-OtherWriter $fine $me) '' 'only reading, or denied'
    foreach ($bit in @(0x2, 0x4, 0x40, 0x10000, 0x40000, 0x80000, 0x10000000, 0x40000000)) { Assert-Equal (Find-OtherWriter ($fine + (& $rule $other $bit)) $me) $other "right $bit" }
    if (-not $OnWindows) { return }
    Reset-State
    [void][System.IO.Directory]::CreateDirectory($Commands)
    & icacls $Commands /grant '*S-1-5-32-547:(OI)(CI)M' | Out-Null
    Invoke-Installer @('-PinFile', $NewPin); Assert-Exit 1 'one more account'; Assert-Said 'can write to'
    & icacls $Commands /remove '*S-1-5-32-547' | Out-Null
    Invoke-Installer @('-PinFile', $NewPin); Assert-Exit 0
    Invoke-Lc 'doctor'; Assert-Exit 0; Assert-NotSaid 'nobody else can'
}
$Tests.volume_archive = {
    Use-Fresh
    $x = Join-Path $Root 'x.zip'
    New-Repack $x { param($Dir) & python3 -c "import sys,tarfile; t=tarfile.open(sys.argv[1],'w:gz'); i=tarfile.TarInfo('link'); i.type=tarfile.SYMTYPE; i.linkname='/etc/passwd'; t.addfile(i)" "$Dir/librechat-data.tar.gz" }
    Invoke-Lc @('restore', $x, '--yes'); Assert-Exit 1 'a link in the volume'; Assert-Said 'librechat-data.tar.gz'; Assert-Store 'B'
    New-Repack $x { param($Dir) & python3 -c "import io,sys,tarfile; p=sys.argv[1]; b=open(p,'rb').read(); s=tarfile.open(fileobj=io.BytesIO(b)); t=tarfile.open(p,'w:gz'); [(setattr(m,'mode',0o4777), t.addfile(m, s.extractfile(m) if m.isfile() else None)) for m in s]; t.close()" "$Dir/librechat-data.tar.gz" }
    Invoke-Lc @('restore', $x, '--yes'); Assert-Exit 0; Assert-Store 'A'
    if (-not $OnWindows) { Assert-Equal (Get-Mode @("$S/live-data/sub", "$S/live-data/sub/only-A")) '755 644' 'modes' }
}
$Tests.hints = {
    Use-Fresh
    Invoke-Killed '*psql*' @('restore', $A, '--yes')
    Remove-Any "$D/.env"
    Invoke-Lc 'doctor'; Assert-Exit 1; Assert-Said 'Unfinished restore'; Assert-Said 'To continue, run:'
    Use-Fresh; Invoke-Lc 'update'
    Invoke-Lc @('update', '--pin-file', $OldPin); Assert-Exit 1 'older version'; Invoke-Printed; Assert-Exit 0 'printed command'; Assert-Version $Old
    Invoke-Lc 'status' @{ STUB_FAIL = '*table*' }; Assert-Exit 1 'status without a container list'
    # cmd.exe cannot run a line that starts with "&".
    $folder = Join-Path $H 'my bin'
    # Another program of this name comes first in the PATH, so the full path is needed on Windows too.
    Write-Text "$Bin/librechat.cmd" "@echo off`r`n"
    Invoke-Shell @('-File', $Script, '-Dir', $D, '-BinDir', $folder, '-NonInteractive')
    Remove-Any "$Bin/librechat.cmd"
    Assert-Said '  Show the version and the state'
    Assert-True ($T.Out -match '(?m)then run in PowerShell:\r?\n +& ') 'the guide does not say in PowerShell'
    Invoke-Shell @('-File', (Join-Path $folder 'librechat-command.ps1'), 'restore', $A)
    Assert-True ($T.Out -match 'in PowerShell, run:\r?\n +& ') 'the restore line does not say in PowerShell'
}
$Tests.search_index_is_built_again = {
    Use-Fresh
    Invoke-Lc @('restore', $A, '--yes'); Assert-Equal (Read-Text "$S/live-marks") 'build again' 'marks after a restore'
    Write-Text "$S/sick" $New; Remove-Any "$S/live-marks"
    Invoke-Lc @('update', '--timeout', '1'); Assert-Equal (Read-Text "$S/live-marks") 'build again' 'marks after a rollback'
}

# ---------------------------------------------------------------- run

try {
    Reset-State
    $T.Name = 'template'
    Invoke-Installer @('-PinFile', $OldPin)
    if ($T.Code -ne 0) { Write-Bad 'install'; exit 1 }
    Set-Data 'A'
    Invoke-Lc @('backup', $A)
    if ($T.Code -ne 0) { Write-Bad 'backup'; exit 1 }
    Set-Data 'B'
    $T.BaseImports = Get-ImportCount
    [void][System.IO.Directory]::CreateDirectory("$Root/template")
    Copy-Item -LiteralPath $H -Destination "$Root/template/home" -Recurse -Force
    Copy-Item -LiteralPath $S -Destination "$Root/template/state" -Recurse -Force

    $n = 0
    foreach ($name in $Tests.Keys) {
        $n++
        if ($Select -match '^([12])/2$') { if ($n % 2 -ne [int]$Matches[1] % 2) { continue } } elseif ($name -notlike $Select) { continue }
        $T.Name = $name
        $failed = $T.Failed
        try { & $Tests[$name] } catch { Write-Bad "the test itself broke: $_ $($_.ScriptStackTrace)" }
        if ($T.Failed -eq $failed) { [Console]::Out.WriteLine("ok   $name") }
    }
    [Console]::Out.WriteLine("$($T.Passed) checks passed, $($T.Failed) failed")
} finally {
    $listener.Stop()
    Remove-Item -LiteralPath $Root -Recurse -Force -ErrorAction SilentlyContinue
}
if ($T.Failed) { exit 1 }
