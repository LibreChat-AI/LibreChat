<#
.SYNOPSIS
LibreChat one-command installer and CLI for Windows (PowerShell 5.1 and 7).
.DESCRIPTION
Usage: irm https://librechat.ai/install.ps1 | iex
Running it again renews the librechat command, repairs missing files and keeps your data.
The whole script runs inside Invoke-LibreChatEntry on the last line, so a cut download runs nothing.
.PARAMETER Dir
Install folder (default: %LOCALAPPDATA%\LibreChat)
.PARAMETER BinDir
Folder for the librechat command (default: the folder "bin" in the install folder)
.PARAMETER Port
Local port for LibreChat (default: 3080)
.PARAMETER AdminPort
Local port for the admin panel (default: 3000)
.PARAMETER PinFile
Use a local reviewed pin.env file
.PARAMETER Timeout
How many seconds to wait until LibreChat is ready (default: 180)
#>
param(
    [string]$Dir = '',
    [string]$BinDir = '',
    [int]$Port = 0,
    [int]$AdminPort = 0,
    [string]$PinFile = '',
    [int]$Timeout = 180,
    [switch]$NonInteractive,
    [switch]$Yes,
    [switch]$NoOpen,
    [switch]$Help
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# BEGIN CLI SOURCE
$script:CliSource = @'
# LibreChat local stack installer and CLI for Windows (PowerShell 5.1 and 7).
# The Unix version is install.sh. Both follow the same recovery table.
Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'
$Argv = @($args)

# BEGIN PIN DEFAULTS
$DefaultPinEnv = @"
# Reviewed LibreChat installer release pin.
# Updated only through a reviewed pull request. Do not auto-select GitHub tags.
PIN_SCHEMA=1
MIN_CLI_VERSION=1
RELEASE_VERSION=v0.9.0
RELEASE_COMMIT=1587bdc6226d5f812e98844c5f25fcec46e3d11a
COMPOSE_SHA256=a13d29c987aba618b396fe5d79e07ae02983c81f27a21cea8a812af1db6f3e77
ENV_EXAMPLE_SHA256=fd324dc82c3ce059cd14767a1fa9614dfd08cf38a78bef60d47094b04da80556
PREVIOUS_VERSION=v0.8.9
PREVIOUS_COMMIT=d4e85d2205c78413ee27d631d7e3b7313556f21d
MIN_COMPOSE_VERSION=2.24.4
SERVICES=api admin-panel mongodb meilisearch vectordb rag_api
CONTAINER_NAMES=LibreChat admin-panel chat-mongodb chat-meilisearch vectordb rag_api
IMAGE_API=ghcr.io/librechat-ai/librechat:v0.9.0@sha256:dbaab12c2c7708d8cf0e30c8ee93d151d795f53af85cc86477296edb993f88f6
IMAGE_ADMIN_PANEL=ghcr.io/librechat-ai/librechat-admin-panel:latest@sha256:3fff220b7482541e99d9e2d5eab38cc2f2b1ffc2e0b3dd85983ea1b85b671a41
IMAGE_MONGODB=docker.io/library/mongo:8.0.20@sha256:098862b1339f031900ca66cf8fef799e616d6324fa41b9a263f2ec899552c1ef
IMAGE_MEILISEARCH=docker.io/getmeili/meilisearch:v1.35.1@sha256:8b57fc3c7f46535ddef3828df1538465ac19d892eb57c9a10da6df0880bd5856
IMAGE_VECTORDB=docker.io/pgvector/pgvector:0.8.0-pg15-trixie@sha256:8809cfffff0082cf260c9ac752f1dd1afc77f6f0a55c4e6411321e78efc3d9a5
IMAGE_RAG_API=ghcr.io/librechat-ai/librechat-rag-api-dev-lite:latest@sha256:c28270c54cd995b766ff880babd442d58aaf6a414808c5246a612a782fe02a4b
"@
# END PIN DEFAULTS

$CliVersion = 1
$DefaultInstallDir = '__LIBRECHAT_DEFAULT_DIR__'
$DefaultPinUrl = 'https://raw.githubusercontent.com/LibreChat-AI/LibreChat/main/install/pin.env'
$DefaultRawBaseUrl = 'https://raw.githubusercontent.com/LibreChat-AI/LibreChat'
$InstallerUrl = 'https://librechat.ai/install.ps1'
$BackupWarning = 'A backup can run programs on this computer. The checks find damage, not bad intent. Restore only backups you made.'
$CommandFile = 'librechat-command.ps1'
$OwnMark = 'LibreChat local stack installer and CLI'
# On the containers of our own "compose run" commands, so that no other container is ever removed.
$JobLabel = 'ai.librechat.job'

$AppServices = @('api', 'admin-panel', 'rag_api')
$DbServices = @('mongodb', 'vectordb')
$AllServices = $AppServices + $DbServices + 'meilisearch'
$ImageRepos = [ordered]@{
    'api'         = @('IMAGE_API', 'ghcr.io/librechat-ai/librechat')
    'admin-panel' = @('IMAGE_ADMIN_PANEL', 'ghcr.io/librechat-ai/librechat-admin-panel')
    'rag_api'     = @('IMAGE_RAG_API', 'ghcr.io/librechat-ai/librechat-rag-api-dev-lite')
    'mongodb'     = @('IMAGE_MONGODB', 'docker.io/library/mongo')
    'vectordb'    = @('IMAGE_VECTORDB', 'docker.io/pgvector/pgvector')
    'meilisearch' = @('IMAGE_MEILISEARCH', 'docker.io/getmeili/meilisearch')
}
# Files of a backup archive. Each one has its SHA-256 in manifest.env.
$ArchiveFiles = [ordered]@{
    ENV = 'env'; PIN = 'pin.env'; COMPOSE = 'docker-compose.yml'; MONGODB = 'mongodb.archive.gz'; VECTORDB = 'vectordb.sql.gz'
    DATA = 'librechat-data.tar.gz'; IMAGES = 'images.zip'; UPLOADS = 'uploads.zip'
}
$ArchiveOptional = [ordered]@{
    OVERRIDE = 'docker-compose.override.yml'; OVERRIDE_YAML = 'docker-compose.override.yaml'; LIBRECHAT_YAML = 'librechat.yaml'
}
$JournalKeys = @('OP', 'PHASE', 'STEP', 'FROM_VERSION', 'TARGET_VERSION', 'FROM_PIN', 'TARGET_PIN', 'BACKUP_PATH', 'BACKUP_SHA256',
    'SAFETY_BACKUP', 'SAFETY_SHA256', 'EMPTY_TARGET', 'ORIG_RUNNING', 'STARTED_DB', 'YES', 'BACKUP_OVERRIDE', 'TIMEOUT', 'CONFIG_COPY')

$OnWindows = ($env:OS -eq 'Windows_NT')
$Utf8 = New-Object System.Text.UTF8Encoding($false)
$Halt = 'librechat: the reason was already printed'
$J = @{}
$Lc = @{
    Dir = ''; Project = ''; Command = ''; Timeout = 180; Yes = $false; WithoutSafety = $false; ExitCode = 0
    Lock = $null; WorkDirs = @(); Spool = @{}; JournalLive = $false; Running = @(); Extra = @(); RestoreMode = 'new'
    OldDirs = @(); CopyOf = ''; OldLock = ''; Paused = ''; Apart = ''
}

# Names, labels, logs and files can come from outside and hold codes that a terminal takes as a command. Line ends and tabs stay.
function Remove-ControlCode {
    param([string]$Text)
    return $Text -replace '\x1b\[[0-?]*[ -/]*[@-~]' -replace '\x1b[\]P^_X][^\x07\x1b\n]*(\x07|\x1b\\)?' -replace '\r(?!\n)|[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]'
}

function Write-Info { param([string]$Message) [Console]::Out.WriteLine((Remove-ControlCode $Message)) }
function Write-ErrLine { param([string]$Message) [Console]::Error.WriteLine((Remove-ControlCode "Error: $Message")) }

# What was typed before a question was there is no answer to it. The keys are dropped before the question is shown, so
# an answer to it always counts. Only for a console: the callers refuse another input.
function Read-Answer {
    param([string]$Question)
    try { while ([Console]::KeyAvailable) { [void][Console]::ReadKey($true) } } catch { Write-Verbose "$_" }
    return (Read-Host (Remove-ControlCode $Question))
}

# Ends the command after its message was printed. Any other "throw" is printed as an error.
function Exit-Command {
    param([int]$Code)
    $Lc.ExitCode = $Code
    throw $Halt
}

# ---------------------------------------------------------------- text and paths

function InFolder { param([string]$Name) return (Join-Path $Lc.Dir $Name) }

function Resolve-HostPath {
    param([string]$Path)
    if ($Path -match '[\r\n]') { throw 'A path with a line break cannot be used. Nothing was changed.' }
    $full = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($PWD.ProviderPath, $Path))
    if ($full -ne [System.IO.Path]::GetPathRoot($full)) { $full = $full.TrimEnd('\', '/') }
    return $full
}

# Quotes for PowerShell, and where possible for cmd.exe too. PowerShell also ends a string at curly quotes.
function Format-Argument {
    param([string]$Value)
    if ($Value -match '^[A-Za-z0-9._:\\/-]+$') { return $Value }
    if ($Value -match '^[A-Za-z0-9._:\\/ ()+,=@#~-]+$') { return "`"$Value`"" }
    return "'" + [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($Value) + "'"
}

# A command line the user can copy: full path when needed, --dir for another install.
function Format-CliLine {
    param([string]$Name, [string[]]$Arguments = @())
    $all = @($Name)
    if ($Lc.Dir -and $Lc.Dir -ne $DefaultInstallDir) { $all += @('--dir', $Lc.Dir) }
    $all += $Arguments
    $program = 'librechat'
    if ($Lc.Command) {
        $found = Get-Command librechat -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $found -or $found.Source -ne $Lc.Command) { $program = Format-Argument $Lc.Command }
        if ($program -match '^["'']') { $program = "& $program" }
        # cmd.exe would read these characters as its own when librechat.cmd passes them on.
        if (($all -join '') -match '[&|<>^%!"]') {
            $script = Join-Path (Split-Path -Parent $Lc.Command) $CommandFile
            $program = "powershell.exe -NoProfile -ExecutionPolicy Bypass -File $(Format-Argument $script)"
        }
    }
    return (@($program) + @($all | ForEach-Object { Format-Argument $_ })) -join ' '
}

# cmd.exe knows neither "&" in front of a program nor single quotes.
function Test-PowerShellOnly { param([string]$Line) return ($Line -match "^&|'") }
function Format-Run { param([string]$Goal, [string]$Line) return "$Goal,$(if (Test-PowerShellOnly $Line) { ' in PowerShell,' }) run:`n  $Line" }
function Format-Inline { param([string]$Name, [string[]]$Arguments = @()) $line = Format-CliLine $Name $Arguments; return "$line$(if (Test-PowerShellOnly $line) { ' (in PowerShell)' })" }

function Format-RestoreLine {
    param([string]$Archive, [bool]$VersionChange, [bool]$BackupOverride, [string[]]$More = @())
    $list = @($Archive, '--yes')
    if ($VersionChange) { $list += '--allow-version-change' }
    if ($BackupOverride) { $list += '--use-backup-override' }
    return (Format-CliLine 'restore' ($list + $More))
}

function Format-InstallerLine {
    $line = "& ([scriptblock]::Create((irm $InstallerUrl)))"
    if ($Lc.Dir) { $line += " -Dir $(Format-Argument $Lc.Dir)" }
    if ($Lc.Command) { $line += " -BinDir $(Format-Argument (Split-Path -Parent $Lc.Command))" }
    return $line
}

# ---------------------------------------------------------------- system helpers

function Get-FileSha256 {
    param([string]$Path)
    $sha = [System.Security.Cryptography.SHA256]::Create()
    $stream = [System.IO.File]::OpenRead($Path)
    try { return ([BitConverter]::ToString($sha.ComputeHash($stream)) -replace '-', '').ToLowerInvariant() }
    finally { $stream.Dispose(); $sha.Dispose() }
}

function Get-RandomHex {
    param([int]$ByteCount)
    $bytes = New-Object byte[] $ByteCount
    $rng = [System.Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($bytes) } finally { $rng.Dispose() }
    return ([BitConverter]::ToString($bytes) -replace '-', '').ToLowerInvariant()
}

function Get-Timestamp { return [DateTime]::UtcNow.ToString('yyyyMMdd-HHmmss') }
function Test-File { param([string]$Path) return ($Path -and (Test-Path -LiteralPath $Path -PathType Leaf)) }
function Remove-File { param([string[]]$Path) foreach ($p in $Path) { if (Test-File $p) { [System.IO.File]::Delete($p) } } }

function Get-MySid { return [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value }

# Only this user, Windows itself and the administrators can open the file or folder afterwards.
function Set-PrivateAccess {
    param([string]$Path)
    $folder = Test-Path -LiteralPath $Path -PathType Container
    if (-not $OnWindows) {
        & chmod $(if ($folder) { '700' } else { '600' }) $Path
        if ($LASTEXITCODE -ne 0) { throw "Could not protect $Path." }
        return
    }
    $acl = if ($folder) { New-Object System.Security.AccessControl.DirectorySecurity } else { New-Object System.Security.AccessControl.FileSecurity }
    $inherit = if ($folder) { 'ContainerInherit, ObjectInherit' } else { 'None' }
    $acl.SetAccessRuleProtection($true, $false)
    foreach ($sid in @((Get-MySid), 'S-1-5-18', 'S-1-5-32-544')) {
        $who = New-Object System.Security.Principal.SecurityIdentifier($sid)
        $acl.AddAccessRule((New-Object System.Security.AccessControl.FileSystemAccessRule($who, 'FullControl', $inherit, 'None', 'Allow')))
    }
    Set-Acl -LiteralPath $Path -AclObject $acl
}

# Says who else owns the folder or can write to it. Empty when nobody else can.
function Get-FolderProblem {
    param([string]$Path, [switch]$Mine)
    if (-not $OnWindows) {
        $owner, $mode = (& stat -c '%u %a' $Path) -split ' '
        if ($owner -ne (& id -u) -and ($Mine -or $owner -ne '0')) { return "$Path belongs to another user (id $owner)." }
        if ($mode -match '[2367]$') { return "Everybody can write to $Path." }
        return ''
    }
    $type = [System.Security.Principal.SecurityIdentifier]
    $acl = Get-Acl -LiteralPath $Path
    $owner = $acl.GetOwner($type).Value
    $good = @((Get-MySid), 'S-1-5-32-544')
    if (-not $Mine) { $good += @('S-1-5-18', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464') }
    if ($good -notcontains $owner) { return "$Path belongs to another user ($owner)." }
    $sid = Find-OtherWriter @($acl.GetAccessRules($true, $true, $type))
    if (-not $sid) { return '' }
    $name = try { (New-Object $type($sid)).Translate([System.Security.Principal.NTAccount]).Value } catch { $sid }
    return "$name can write to $Path."
}

# The first account with write rights that is not this user, Windows itself or an administrator.
function Find-OtherWriter {
    param([object[]]$Rule, [string]$Me = (Get-MySid))
    # Create, append, delete, change rights, take ownership, and the two general write rights.
    $write = 0x2 -bor 0x4 -bor 0x40 -bor 0x10000 -bor 0x40000 -bor 0x80000 -bor 0x10000000 -bor 0x40000000
    # System, administrators, the Windows installer. The last two mean the owner, who was checked before.
    $good = @($Me, 'S-1-5-18', 'S-1-5-32-544', 'S-1-5-80-956008885-3418522649-1831038044-1853292631-2271478464', 'S-1-3-0', 'S-1-3-4')
    foreach ($r in $Rule) {
        if ("$($r.AccessControlType)" -eq 'Allow' -and $good -notcontains $r.IdentityReference.Value -and ([int]$r.FileSystemRights -band $write)) { return $r.IdentityReference.Value }
    }
    return ''
}

function New-Folder { param([string[]]$Path) foreach ($p in $Path) { [void][System.IO.Directory]::CreateDirectory($p) } }

# A private work folder. It is protected while it is still empty and removed when the command ends.
# The lock file names it before it exists, so that the next command can remove it when this one is
# killed. Nothing else is ever removed as a leftover.
function New-WorkFolder {
    param([string]$Parent = $Lc.Dir)
    $path = Join-Path $Parent ".librechat-work.$(Get-RandomHex 4)"
    if ($Lc.Lock) {
        $bytes = $Utf8.GetBytes("WORK=$(if ($Parent -eq $Lc.Dir) { Split-Path -Leaf $path } else { $path })`n")
        $Lc.Lock.Write($bytes, 0, $bytes.Length)
        $Lc.Lock.Flush($true)
    }
    New-Folder $path
    $Lc.WorkDirs += $path
    Set-PrivateAccess $path
    return $path
}

function Remove-WorkFolder {
    param([string]$Path)
    if ($Path -and (Split-Path -Leaf $Path) -match '^\.librechat-work\.[0-9a-f]{8}$' -and (Test-Path -LiteralPath $Path)) {
        Remove-Item -LiteralPath $Path -Recurse -Force -ErrorAction SilentlyContinue
    }
}

# Where a file is written before it gets its name: in a work folder of ours on the same drive.
function Get-TempPath {
    param([string]$Path)
    foreach ($dir in $Lc.WorkDirs) { if ($Path.StartsWith($dir + [System.IO.Path]::DirectorySeparatorChar)) { return "$Path.new" } }
    $parent = Split-Path -Parent $Path
    if (-not $Lc.Spool.ContainsKey($parent)) { $Lc.Spool[$parent] = New-WorkFolder $parent }
    return (Join-Path $Lc.Spool[$parent] 'file.new')
}

# One step for readers: they see the old file or the new one, never none and never a part.
function Move-Over {
    param([string]$Source, [string]$Path)
    if (Test-File $Path) { [System.IO.File]::Replace($Source, $Path, [NullString]::Value) } else { [System.IO.File]::Move($Source, $Path) }
}

# The file is private before the first byte is written, and complete on the disk before it gets its name.
function Write-File {
    param([string]$Path, [string]$Text = '', [byte[]]$Bytes = $null)
    if ($null -eq $Bytes) { $Bytes = $Utf8.GetBytes($Text) }
    $tmp = Get-TempPath $Path
    [System.IO.File]::WriteAllText($tmp, '')
    Set-PrivateAccess $tmp
    $stream = [System.IO.File]::OpenWrite($tmp)
    try { $stream.Write($Bytes, 0, $Bytes.Length); $stream.Flush($true) } finally { $stream.Dispose() }
    Move-Over $tmp $Path
}

function Copy-File { param([string]$Source, [string]$Path) Write-File $Path -Bytes ([System.IO.File]::ReadAllBytes($Source)) }

function Get-FreeDiskMb {
    param([string]$Path)
    while (-not (Test-Path -LiteralPath $Path)) { $Path = Split-Path -Parent $Path }
    try {
        # The longest mount point that holds the folder. On Windows this is the drive.
        $drive = [System.IO.DriveInfo]::GetDrives() | Where-Object { $Path.StartsWith($_.Name, [StringComparison]::OrdinalIgnoreCase) } |
            Sort-Object { $_.Name.Length } | Select-Object -Last 1
        return [int64][Math]::Floor($drive.AvailableFreeSpace / 1MB)
    } catch { return [int64]-1 }
}

function Get-SizeMb {
    param([string[]]$Path)
    $sum = [int64]0
    foreach ($p in $Path) {
        if (Test-Path -LiteralPath $p) { foreach ($f in (Get-ChildItem -LiteralPath $p -Recurse -File -Force)) { $sum += $f.Length } }
    }
    return [int64][Math]::Ceiling($sum / 1MB)
}

# Returns 0 equal, 1 newer, 2 older, 3 not comparable.
function Compare-SemVer {
    param([string]$A, [string]$B)
    $x = @(($A -replace '^v' -replace '[-+].*$').Split('.')) + @('0', '0', '0')
    $y = @(($B -replace '^v' -replace '[-+].*$').Split('.')) + @('0', '0', '0')
    for ($i = 0; $i -lt 3; $i++) {
        if ($x[$i] -notmatch '^[0-9]{1,9}$' -or $y[$i] -notmatch '^[0-9]{1,9}$') { return 3 }
        if ([int]$x[$i] -gt [int]$y[$i]) { return 1 }
        if ([int]$x[$i] -lt [int]$y[$i]) { return 2 }
    }
    return 0
}

function Test-Port { param([string]$Value) return ($Value -match '^[0-9]{1,5}$' -and [int]$Value -ge 1 -and [int]$Value -le 65535) }

function Read-EnvValue {
    param([string]$Path, [string]$Key)
    $found = ''
    if (-not (Test-File $Path)) { return $found }
    foreach ($raw in [System.IO.File]::ReadAllLines($Path)) {
        if ($raw -notmatch ('^\s*(?:export\s+)?' + [regex]::Escape($Key) + '\s*=\s*(.*)$')) { continue }
        $val = $Matches[1]
        if ($val -match '^"([^"]*)' -or $val -match "^'([^']*)") { $found = $Matches[1] }
        else { $found = ($val -replace '\s+#.*$').TrimEnd() }
    }
    return $found
}

# Copies an env file and sets these keys, in place where the key exists.
function Set-EnvValue {
    param([string]$Source, [string]$Path, [System.Collections.IDictionary]$Values)
    $left = New-Object System.Collections.Generic.List[string]
    foreach ($k in $Values.Keys) { $left.Add($k) }
    $out = New-Object System.Collections.Generic.List[string]
    foreach ($line in [System.IO.File]::ReadAllLines($Source)) {
        $key = ($line -split '=', 2)[0] -replace '^# (UID|GID|ADMIN_PANEL_PORT)$', '$1'
        if ($line -notmatch '=' -or -not $Values.Contains($key)) { $out.Add($line) }
        elseif ($left.Remove($key)) { $out.Add("$key=$($Values[$key])") }
    }
    foreach ($k in $left) { $out.Add("$k=$($Values[$k])") }
    Write-File $Path (($out -join "`n") + "`n")
}

# ---------------------------------------------------------------- pin file

# Checks every value. Unknown keys are ignored, so a later pin can add keys; MIN_CLI_VERSION tells
# older commands when that is not enough.
function Read-Pin {
    param([string]$Path)
    if (-not (Test-File $Path)) { throw "Pin file not found: $Path" }
    $pin = @{ MIN_CLI_VERSION = '1'; MIN_COMPOSE_VERSION = '2.24.4'
        CONTAINER_NAMES = 'LibreChat admin-panel chat-mongodb chat-meilisearch vectordb rag_api' }
    foreach ($line in [System.IO.File]::ReadAllLines($Path)) {
        if (-not $line -or $line.StartsWith('#')) { continue }
        $key, $val = $line -split '=', 2
        if ($null -eq $val) { throw "Invalid line in pin file: $Path" }
        if ($val -match '[^A-Za-z0-9 ._:/@-]') { throw "Disallowed character in pin value for $key" }
        $pin[$key] = $val
    }
    if (-not $pin['PIN_SCHEMA']) { throw "This is not a pin file, PIN_SCHEMA is missing: $Path" }
    if ($pin.PIN_SCHEMA -ne '1' -or $pin.MIN_CLI_VERSION -notmatch '^[0-9]{1,4}$' -or [int]$pin.MIN_CLI_VERSION -gt $CliVersion) {
        throw ("This needs a newer librechat command. Nothing was changed.`n" +
            "Run the installer again. It renews the command and keeps your data. In PowerShell, run:`n  $(Format-InstallerLine)")
    }
    $rules = [ordered]@{ RELEASE_VERSION = '^v[0-9]{1,5}\.[0-9]{1,5}\.[0-9]{1,5}$'; RELEASE_COMMIT = '^[0-9a-f]{40}$'
        COMPOSE_SHA256 = '^[0-9a-f]{64}$'; ENV_EXAMPLE_SHA256 = '^[0-9a-f]{64}$' }
    foreach ($key in $rules.Keys) { if ("$($pin[$key])" -cnotmatch $rules[$key]) { throw "Invalid $key in $Path" } }
    # A pin chooses the version of an image, never another image.
    foreach ($svc in $ImageRepos.Keys) {
        $key, $repo = $ImageRepos[$svc]
        if ("$($pin[$key])" -cnotmatch ('^' + [regex]::Escape($repo) + ':[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$')) {
            throw "The pin must name $repo with a tag and a digest, but it says: $($pin[$key])"
        }
    }
    return $pin
}

# Identity of a pin: version, commit, Compose hash and the six image digests. Empty when unusable.
function Get-PinId {
    param([string]$Path)
    try { $pin = Read-Pin $Path } catch { return '' }
    $text = (@('RELEASE_VERSION', 'RELEASE_COMMIT', 'COMPOSE_SHA256') + @($ImageRepos.Values | ForEach-Object { $_[0] }) | ForEach-Object { $pin[$_] }) -join "`n"
    $sha = [System.Security.Cryptography.SHA256]::Create()
    try { return ([BitConverter]::ToString($sha.ComputeHash($Utf8.GetBytes($text))) -replace '-', '').ToLowerInvariant() } finally { $sha.Dispose() }
}

function Get-PinVersion {
    $version = Read-EnvValue (InFolder 'pin.env') 'RELEASE_VERSION'
    if ($version) { return $version } else { return 'unknown' }
}

function Write-PinCompose {
    param([hashtable]$Pin, [string]$Path)
    Write-File $Path @"
# Managed by the LibreChat installer and CLI, and written again on every start.
# Put your own settings in docker-compose.override.yml instead.
services:
  api:
    image: $($Pin.IMAGE_API)
    ports: !override
      - "127.0.0.1:`${PORT:-3080}:`${PORT:-3080}"
  admin-panel:
    image: $($Pin.IMAGE_ADMIN_PANEL)
    ports: !override
      - "127.0.0.1:`${ADMIN_PANEL_PORT:-3000}:3000"
  mongodb:
    image: $($Pin.IMAGE_MONGODB)
    user: !reset null
    volumes: !override
      - mongodb-data:/data/db
  meilisearch:
    image: $($Pin.IMAGE_MEILISEARCH)
    user: !reset null
    volumes: !override
      - meili-data:/meili_data
  vectordb:
    image: $($Pin.IMAGE_VECTORDB)
  rag_api:
    image: $($Pin.IMAGE_RAG_API)

volumes:
  mongodb-data:
  meili-data:

"@
}

# ---------------------------------------------------------------- downloads

# Returns the HTTP status, or 0. Redirects are not followed, so HTTPS can never become HTTP.
function Invoke-Http {
    param([string]$Url, [string]$Path = '', [int]$Seconds = 4)
    try {
        [Net.ServicePointManager]::SecurityProtocol = [Net.ServicePointManager]::SecurityProtocol -bor [Net.SecurityProtocolType]::Tls12
        $request = [System.Net.HttpWebRequest]::Create($Url)
        $request.Timeout = $Seconds * 1000
        $request.ReadWriteTimeout = $Seconds * 1000
        $request.AllowAutoRedirect = $false
        if (-not $Path) { $request.Proxy = $null }
        $response = $request.GetResponse()
        try {
            if ($Path -and [int]$response.StatusCode -eq 200) {
                $file = [System.IO.File]::Create($Path)
                try { $response.GetResponseStream().CopyTo($file) } finally { $file.Dispose() }
            }
            return [int]$response.StatusCode
        } finally { $response.Close() }
    } catch { return 0 }
}

function Get-Download {
    param([string]$Url, [string]$Path)
    if ($Url.StartsWith('file://')) {
        $local = ([Uri]$Url).LocalPath
        if (-not (Test-File $local)) { return $false }
        Copy-File $local $Path
        return $true
    }
    if (-not $Url.StartsWith('https://')) { throw "Refusing non-HTTPS URL: $Url" }
    return ((Invoke-Http $Url $Path 60) -eq 200)
}

# Downloads a file of the pin's commit and accepts it only with the expected hash.
function Get-VerifiedFile {
    param([hashtable]$Pin, [string]$Name, [string]$Hash, [string]$Path)
    $base = if ($env:LIBRECHAT_RAW_BASE_URL) { $env:LIBRECHAT_RAW_BASE_URL } else { $DefaultRawBaseUrl }
    $url = "$base/$($Pin.RELEASE_COMMIT)/$Name"
    $tmp = Join-Path (Split-Path -Parent (Get-TempPath $Path)) 'download'
    try {
        if (-not (Get-Download $url $tmp)) { throw "Could not download $url. Check the network connection and retry." }
        $actual = Get-FileSha256 $tmp
        if ($actual -ne $Hash) { throw "SHA-256 verification failed for $Name (expected $Hash, got $actual). The download may be cut or changed." }
        Move-Over $tmp $Path
    } finally { Remove-File $tmp }
}

# ---------------------------------------------------------------- Docker

function Copy-Stream {
    param([System.IO.Stream]$Source, [System.Diagnostics.Process]$Process)
    $buffer = New-Object byte[] 1048576
    while (($n = $Source.Read($buffer, 0, $buffer.Length)) -gt 0) {
        # The program may stop reading early. Its exit code decides then.
        try { $Process.StandardInput.BaseStream.Write($buffer, 0, $n) } catch [System.IO.IOException] { return }
    }
}

# Runs docker. -OutFile saves its output (-Gzip compresses it), -InFile feeds a file (-Gunzip unpacks it)
# after -InText, -Show leaves the screen to docker, which draws a download itself, -Say shows each line that it says, cleaned,
# -Must names the error to throw when it fails.
function Invoke-Docker {
    param([string[]]$Arguments, [string]$OutFile = '', [switch]$Gzip, [string]$InText = '', [string]$InFile = '', [switch]$Gunzip,
        [switch]$Show, [switch]$Say, [string]$Must = '', [string]$Program = 'docker')
    $exe = Get-Command $Program -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if (-not $exe) { throw "$Program was not found." }
    $info = New-Object System.Diagnostics.ProcessStartInfo
    $info.FileName = $exe.Source
    $info.UseShellExecute = $false
    $info.RedirectStandardOutput = -not $Show
    $info.RedirectStandardError = -not $Show
    $info.RedirectStandardInput = [bool]$InFile
    if ($Say) { $info.StandardErrorEncoding = $Utf8 }
    if ($Lc.Dir -and (Test-Path -LiteralPath $Lc.Dir)) { $info.WorkingDirectory = $Lc.Dir }
    if ($PSVersionTable.PSVersion.Major -ge 6) { foreach ($a in $Arguments) { $info.ArgumentList.Add($a) } }
    else {
        $info.Arguments = @($Arguments | ForEach-Object {
                if ($_ -eq '' -or $_ -match '[\s"]') { '"' + ($_ -replace '(\\*)"', '$1$1\"' -replace '(\\+)$', '$1$1') + '"' } else { $_ }
            }) -join ' '
        # Windows PowerShell would put a byte order mark in front of the data.
        if ($InFile) { try { [Console]::InputEncoding = $Utf8 } catch { Write-Verbose "$_" } }
    }

    $process = New-Object System.Diagnostics.Process
    $process.StartInfo = $info
    [void]$process.Start()
    $text = ''; $err = ''; $file = $null; $source = $null; $done = $false
    try {
        if (-not $Show) {
            $errTask = if (-not $Say) { $process.StandardError.ReadToEndAsync() }
            if ($OutFile) {
                $file = [System.IO.File]::Create($OutFile)
                if ($Gzip) { $file = New-Object System.IO.Compression.GZipStream($file, [System.IO.Compression.CompressionMode]::Compress) }
                $outTask = $process.StandardOutput.BaseStream.CopyToAsync($file)
            } else { $outTask = $process.StandardOutput.ReadToEndAsync() }
        }
        if ($InFile) {
            if ($InText) { Copy-Stream (New-Object System.IO.MemoryStream(, $Utf8.GetBytes($InText))) $process }
            $source = [System.IO.File]::OpenRead($InFile)
            if ($Gunzip) { $source = New-Object System.IO.Compression.GZipStream($source, [System.IO.Compression.CompressionMode]::Decompress) }
            Copy-Stream $source $process
            try { $process.StandardInput.Close() } catch [System.IO.IOException] { Write-Verbose "$_" }
        }
        if ($Say) {
            $known = @(Get-SecretPattern)
            while ($null -ne ($line = $process.StandardError.ReadLine())) { [Console]::Error.WriteLine((Hide-Secret $line $known)) }
        }
        if (-not $Show) {
            $out = $outTask.GetAwaiter().GetResult()
            if (-not $OutFile) { $text = $out }
            if ($errTask) { $err = $errTask.GetAwaiter().GetResult() }
        }
        $process.WaitForExit()
        $code = $process.ExitCode
        $done = $true
    } finally {
        # A file that cannot be read or written ends the program too, before it takes the part for the whole.
        if (-not $done) { try { $process.Kill() } catch { Write-Verbose "$_" } }
        if ($null -ne $source) { $source.Dispose() }
        if ($null -ne $file) { $file.Dispose() }
        $process.Dispose()
    }
    if ($code -ne 0 -and $Must) {
        if ($err.Trim()) { [Console]::Error.WriteLine((Hide-Secret $err.Trim())) }
        throw $Must
    }
    return [PSCustomObject]@{ ExitCode = $code; Text = $text; Err = $err; Lines = @($text -split '\r?\n' | Where-Object { $_.Trim() } | ForEach-Object { $_.Trim() }) }
}

function Assert-Docker {
    param([string]$MinVersion = '2.24.4')
    $link = 'https://docs.docker.com/desktop/install/windows-install/'
    if (-not (Get-Command docker -CommandType Application -ErrorAction SilentlyContinue)) { throw "Docker is not installed.`nInstall Docker Desktop for Windows: $link" }
    if ((Invoke-Docker @('info')).ExitCode -ne 0) {
        throw "Docker is installed, but it is not running.`nNext step: start Docker Desktop, wait until it is ready, then retry."
    }
    $version = Invoke-Docker @('compose', 'version', '--short')
    if ($version.ExitCode -ne 0) { throw "Docker Compose v2 is required (docker compose).`nInstall or update Docker Desktop: $link" }
    if ((Compare-SemVer $version.Text.Trim() $MinVersion) -ge 2) {
        throw "Docker Compose $($version.Text.Trim()) is too old. Version $MinVersion or newer is required.`nUpdate Docker Desktop, then retry."
    }
}

function Get-OverrideFile {
    foreach ($name in @('docker-compose.override.yml', 'docker-compose.override.yaml')) { if (Test-File (InFolder $name)) { return (InFolder $name) } }
    return ''
}

# Every Compose call gets its arguments here, so each one uses this install's own project name.
function Get-ComposeArgument {
    param([string[]]$More, [string]$EnvFile = (InFolder '.env'), [string]$Base = (InFolder 'docker-compose.yml'),
        [string]$Pin = (InFolder 'docker-compose.pin.yml'), [string]$Override = (Get-OverrideFile))
    if (-not (Test-File $Base)) { $Base = "$Base.next" }
    $list = @('compose', '-p', $Lc.Project, '--env-file', $EnvFile, '-f', $Base, '-f', $Pin)
    if ($Override) { $list += @('-f', $Override) }
    return ($list + $More)
}

# Containers of this install, found by label so that no file is needed.
function Get-ContainerId {
    param([string[]]$Service, [switch]$All)
    foreach ($svc in $Service) {
        (Invoke-Docker @('ps', $(if ($All) { '-aq' } else { '-q' }), '--filter', "label=com.docker.compose.project=$($Lc.Project)",
                '--filter', 'label=com.docker.compose.oneoff=False', '--filter', "label=com.docker.compose.service=$svc") -Must "Could not ask Docker about $svc.").Lines
    }
}

# Sets Running (our services) and Extra (services from the user's own override).
function Update-Running {
    $lines = (Invoke-Docker @('ps', '--filter', "label=com.docker.compose.project=$($Lc.Project)", '--filter', 'label=com.docker.compose.oneoff=False',
            '--format', '{{.Label "com.docker.compose.service"}}') -Must 'Could not ask Docker which services are running.').Lines
    $Lc.Running = @($AllServices | Where-Object { $lines -contains $_ })
    $Lc.Extra = @($lines | Where-Object { $AllServices -notcontains $_ } | Select-Object -Unique)
}

# Our own one-off containers. A killed command can leave one.
function Get-JobArgument {
    param([string]$Text)
    return (Get-ComposeArgument @('run', '--rm', '--no-deps', '-T', '--label', "$JobLabel=1", '--entrypoint', 'sh', 'api', '-c', $Text))
}

function Remove-OwnJob {
    $ids = (Invoke-Docker @('ps', '-aq', '--filter', "label=com.docker.compose.project=$($Lc.Project)", '--filter', 'label=com.docker.compose.oneoff=True',
            '--filter', "label=$JobLabel=1") -Must 'Could not ask Docker for earlier commands.').Lines
    if ($ids) { [void](Invoke-Docker (@('rm', '-f') + $ids) -Must 'Could not end a container of an earlier command.') }
}

# Somebody else's "docker compose run". Ours are exactly those that Remove-OwnJob removes: the label has the value 1.
function Get-ForeignRun {
    $format = '{{.Names}} [{{.Label "' + $JobLabel + '"}}]'
    $lines = (Invoke-Docker @('ps', '--filter', "label=com.docker.compose.project=$($Lc.Project)", '--filter', 'label=com.docker.compose.oneoff=True',
            '--format', $format) -Must 'Could not ask Docker for running commands.').Lines
    $lines | Where-Object { $_ -notmatch '^\S+ \[1\]$' } | ForEach-Object { ($_ -split ' ')[0] }
}

# They can write to the data, so they have to finish first.
function Assert-NoForeignRun {
    $names = @(Get-ForeignRun) -join ' '
    if (-not $names) { return }
    throw ("A command that you started still runs in a container and can write to the data: $names. No data was changed.`nWait until it is finished, or end it with: docker stop $names`nThen run your command again.")
}

function Stop-Container {
    param([string[]]$Service)
    $ids = @(Get-ContainerId $Service)
    if ($ids) { [void](Invoke-Docker (@('stop') + $ids) -Must "Could not stop $($Service -join ', ').") }
}

function Start-Container {
    param([string[]]$Service)
    $ids = @(); $missing = @()
    foreach ($svc in $Service) {
        $id = @(Get-ContainerId $svc -All)
        # After a move a container still names folders in the old place. Compose makes it again.
        if ($id -and -not $Lc.OldDirs) { $ids += $id } else { $missing += $svc }
    }
    if ($ids) { [void](Invoke-Docker (@('start') + $ids) -Must "Could not start $($Service -join ', ').") }
    if ($missing) { [void](Invoke-Docker (Get-ComposeArgument (@('up', '-d', '--no-deps') + $missing)) -Must "Could not start $($missing -join ', ').") }
}

# Changes when somebody else starts one of the writers.
function Get-WriterState {
    $ids = @(Get-ContainerId $AppServices -All)
    if (-not $ids) { return '' }
    return (Invoke-Docker (@('inspect', '--format', '{{.Id}} {{.State.Running}} {{.State.StartedAt}}') + $ids) -Must 'Could not ask Docker about LibreChat.').Lines -join ' '
}

$StartedByHand = 'LibreChat was started by hand while its data was saved. No data was changed. Run the command again.'

# Stops the writers, starts the databases, and remembers the writers for Assert-Paused. "docker stop" returns
# when they have ended, and Docker does not start them again by itself. One that runs was started since then.
function Suspend-Writer {
    Stop-Container $AppServices
    $Lc.Paused = Get-WriterState
    if ($Lc.Paused -match ' true ') { throw $StartedByHand }
    Start-Database
}

# The stores are saved one after another, so a writer in between would make a mixed copy.
function Assert-Paused {
    Assert-NoForeignRun
    if ((Get-WriterState) -ne $Lc.Paused) { throw $StartedByHand }
}

# Writers are removed before an import: "restart: always" would start a stopped one after a reboot.
# A running one is an error here, so there is no "-f".
function Remove-Writer {
    $ids = @(Get-ContainerId $AppServices -All)
    if ($ids) { [void](Invoke-Docker (@('rm') + $ids) -Must 'Could not remove the LibreChat containers.') }
}

function Start-Database {
    $J.STARTED_DB = @($DbServices | Where-Object { ($J.ORIG_RUNNING -split ' ') -notcontains $_ }) -join ' '
    Write-Journal
    $missing = @($DbServices | Where-Object { -not (Get-ContainerId $_) })
    if ($missing) { Start-Container $missing }
    Wait-Database
}

function Wait-Database {
    for ($i = 0; $i -lt 30; $i++) {
        $mongo = Invoke-Docker (Get-ComposeArgument @('exec', '-T', 'mongodb', 'mongosh', '--quiet', '--eval', 'db.runCommand({ ping: 1 }).ok'))
        $pg = Invoke-Docker (Get-ComposeArgument @('exec', '-T', 'vectordb', 'sh', '-c', 'pg_isready -U "${POSTGRES_USER:-myuser}" -d "${POSTGRES_DB:-mydatabase}"'))
        if ($mongo.ExitCode -eq 0 -and $pg.ExitCode -eq 0) { return }
        Start-Sleep -Seconds 1
    }
    throw 'The databases (mongodb, vectordb) did not become ready.'
}

# The running containers must have the images of the installed pin. An image that the user's own
# override replaces is left out, except LibreChat itself: its version could not be confirmed.
function Test-RunningImage {
    $pin = Read-Pin (InFolder 'pin.env')
    $used = Invoke-Docker (Get-ComposeArgument @('config', '--images'))
    if ($used.ExitCode -ne 0) { Write-ErrLine 'Docker Compose cannot read the installation files.'; return $false }
    foreach ($svc in $AllServices) {
        $want = $pin[$ImageRepos[$svc][0]]
        if ($used.Lines -notcontains $want) {
            if ($svc -ne 'api') { continue }
            Write-ErrLine "Your override file replaces the LibreChat image, so its version cannot be confirmed (expected $want)."
            return $false
        }
        $id = @(Get-ContainerId $svc)
        if (-not $id) {
            if ($svc -ne 'api') { continue }
            Write-ErrLine 'The LibreChat container is not running.'
            return $false
        }
        $image = (Invoke-Docker @('inspect', '--format', '{{.Config.Image}}', $id[0])).Text.Trim()
        if ($image -eq $want) { continue }
        $local = (Invoke-Docker @('inspect', '--format', '{{.Image}}', $id[0])).Text.Trim()
        $digests = (Invoke-Docker @('image', 'inspect', '--format', '{{range .RepoDigests}}{{.}} {{end}}', $local)).Text
        if ($digests.Contains(($want -split '@')[1])) { continue }
        Write-ErrLine "The running image of $svc ($image) does not match the pinned image ($want)."
        return $false
    }
    return $true
}

function Get-InstallPort {
    $port = Read-EnvValue (InFolder '.env') 'PORT'
    if (-not $port) { return '3080' }
    if (Test-Port $port) { return $port }
    return ''
}

function Get-HealthUrl {
    if ($env:LIBRECHAT_HEALTH_URL) { return $env:LIBRECHAT_HEALTH_URL }
    return "http://127.0.0.1:$(Get-InstallPort)/readyz"
}

function Wait-Ready {
    if (-not (Get-InstallPort)) { Write-ErrLine "PORT in $(InFolder '.env') is not a port number."; return $false }
    $url = Get-HealthUrl
    $step = if ($env:LIBRECHAT_POLL_INTERVAL) { [int]$env:LIBRECHAT_POLL_INTERVAL } else { 2 }
    Write-Info "Waiting for LibreChat readiness at $url (limit: $($Lc.Timeout)s)..."
    for ($elapsed = 0; $elapsed -lt $Lc.Timeout; $elapsed += $step) {
        if ((Invoke-Http $url) -eq 200) { return $true }
        if ($elapsed -ge 4 -and -not (Get-ContainerId 'api')) { Write-ErrLine 'The LibreChat container stopped during startup.'; return $false }
        Start-Sleep -Seconds $step
    }
    Write-ErrLine "Timed out waiting for LibreChat readiness after $($Lc.Timeout)s."
    return $false
}

# Starts the installed files and returns true only when the pinned images run and answer.
function Start-AndCheck {
    param([string]$PinId = '')
    [void](Assert-InstalledFile)
    if ($PinId -and (Get-PinId (InFolder 'pin.env')) -ne $PinId) {
        Write-ErrLine 'pin.env does not belong to the version that must be started here.'
        return $false
    }
    $up = @('up', '-d')
    if ($Lc.OldDirs) { $up += '--force-recreate' }
    if ((Invoke-Docker (Get-ComposeArgument $up) -Say).ExitCode -ne 0) { Write-ErrLine 'docker compose up failed.'; return $false }
    return ((Test-RunningImage) -and (Wait-Ready))
}

function Show-FailureHint {
    $logs = Invoke-Docker (Get-ComposeArgument @('logs', '--no-color', '--tail', '40', 'api'))
    Write-Info "`nRecent LibreChat API logs (known secrets removed, check before sharing):"
    Write-Info "$(Hide-Secret ($logs.Text + $logs.Err))`n"
}

# ---------------------------------------------------------------- redaction

# The one rule for a secret, the same as in install.sh: the name of the setting ends in one of these words. A number, or a
# word that says which copy it is, can follow. Passwords in addresses count too, whatever the name is.
$SecretName = '(KEY|SECRET|TOKEN|PASS|PASSWORD|PASSWD|PASSPHRASE|_PWD|CREDS|CREDS_IV|CREDENTIAL|AUTH|AUTHORIZATION|AUTH_HEADER|HEADERS|PRIVATE|JWK|ACCESS_KEY_ID|_STRING)S?(_?[0-9]+|_(PREVIOUS|OLD|NEW|BASE64|JSON|DEV|TEST|PROD))?$'

# Every secret value of the installed .env, the longest first. A value over several lines also gives one for each line.
# From 8 characters on, or from 4 when the name says that it is a secret.
function Get-SecretValue {
    if (-not $Lc.Dir -or -not (Test-File (InFolder '.env'))) { return }
    $text = (Remove-ControlCode ([System.IO.File]::ReadAllText((InFolder '.env')))) -replace '\r'
    $name = '^[ \t]*(?:export[ \t]+)?([A-Za-z_][A-Za-z0-9_.-]*)[ \t]*=[ \t]*'
    $quoted = '("(?:\\.|[^"\\])*"|''[^'']*''|`[^`]*`)'
    # Every line counts for itself, and a value in quotes also over several lines.
    $settings = @([regex]::Matches($text, "(?m)$name(.*)$")) +
        @([regex]::Matches($text, "(?ms)$name$quoted") | Where-Object { $_.Groups[2].Value.Contains("`n") })
    $found = foreach ($setting in $settings) {
        $key = $setting.Groups[1].Value; $value = $setting.Groups[2].Value
        $quote = if ($value -match '^["''`]') { $value.Substring(0, 1) } else { '' }
        if (-not $quote) { $value = $value -replace '(^|[ \t]+)#.*$' }
        elseif ($value -match "(?s)^$quoted") { $value = $Matches[1].Substring(1, $Matches[1].Length - 2) }
        else { $value = $value.Substring(1) -replace "$quote[^$quote]*$"; $quote = '' }
        if ($value.Trim() -match '^(true|false|null|none|user_provided)?$') { continue }
        $least = if ($key -match $SecretName -and $key -notmatch 'MAX_TOKENS$') { 4 } else { 8 }
        if ($least -eq 8 -and $value -notmatch '(?s)://.*@') { continue }
        $forms = @($value)
        # Only double quotes know a backslash as an escape.
        if ($quote -eq '"') { $forms += [regex]::Replace($value, '(?s)\\(.)', { param($m) $m.Groups[1].Value -creplace '^[nr]$', "`n" }) }
        $passwords = @([regex]::Matches($forms[-1], '://[^:/]*:([^/]*)@') | ForEach-Object { $_.Groups[1].Value; [Uri]::UnescapeDataString($_.Groups[1].Value) })
        foreach ($form in $forms) { @($form) + @($form -split '\\n|\n') | ForEach-Object { $_.Trim(' ', "`t") } | Where-Object { $_.Length -ge $least } }
        $passwords | Where-Object { $_.Length -ge 8 }
    }
    return @($found | Where-Object { -not $_.Contains("`n") -and $_ -cnotmatch '^-----[A-Z0-9 ]+-----$' } | Select-Object -Unique | Sort-Object Length -Descending)
}

# A pattern for each value. It finds the value also in an address (%40) and behind a backslash. A short one counts only as
# a whole word, and the \n of a text in one line is no part of a word.
function Get-SecretPattern {
    foreach ($value in @(Get-SecretValue)) {
        $out = [regex]::Replace($value, '(?s)[\uD800-\uDBFF][\uDC00-\uDFFF]|[^A-Za-z0-9_-]', {
                param($m)
                $code = @($Utf8.GetBytes($m.Value) | ForEach-Object { '%{0:x2}' -f $_ }) -join ''
                if ($m.Value -eq ' ') { '(?:[ +]|%20)' } else { '(?:\\?' + [regex]::Escape($m.Value) + "|(?i:$code))" }
            })
        if ($value.Length -ge 8) { $out } else { "(?:(?<![A-Za-z0-9_])|(?<=\\[nrt]))$out(?![A-Za-z0-9_])" }
    }
}

# Takes the control codes and the known secrets out of text of other programs. Never for our own sentences.
function Hide-Secret {
    param([string]$Text, [string[]]$Known = @(Get-SecretPattern))
    $Text = Remove-ControlCode $Text
    foreach ($pattern in $Known) { $Text = $Text -creplace $pattern, '[REDACTED]' }
    $words = '(?:api[_-]?key|access[_-]?key|master[_-]?key|private[_-]?key|creds[_-]?(?:key|iv)|secret(?:[_-]?key)?|token|password|passwd|passphrase|credentials?)'
    $rules = @(
        @('([a-z][a-z0-9+.-]*://)[^\s/"''<>]*@', '$1[REDACTED]@'),
        @('(authorization\\?["'']?\s*[:=]\s*\\?["'']?)([a-z]+[ \t]+)?[^\s"'',;\\]+', '$1[REDACTED]'),
        @('((?:bearer|basic)\s+)[a-z0-9._~+\\/-]{8,}=*', '$1[REDACTED]'),
        @("([a-z0-9_-]*$words\\?[`"']?\s*[:=]\s*)(\\?`"[^`"]*`"|'[^']*'|[^\s`"',;\\&}]+)", '$1[REDACTED]'),
        @('(sk|pk|rk|gsk|xai|ghp|gho|ghs|github_pat|xox[abprs]|glpat|hf|r8)[_-][a-z0-9_-]{12,}', '[REDACTED]'),
        @('AIza[a-z0-9_-]{20,}', '[REDACTED]'),
        @('(AKIA|ASIA)[A-Z0-9]{16}', '[REDACTED]'),
        @('eyJ[a-z0-9_-]+\.[a-z0-9_-]+\.[a-z0-9_-]*', '[REDACTED]'),
        @('(\[REDACTED\]){2,}', '[REDACTED]')
    )
    foreach ($rule in $rules) { $Text = $Text -replace $rule[0], $rule[1] }
    return $Text
}

# ---------------------------------------------------------------- journal
#
# One journal describes unfinished work. A phase is written before the step it names, and the
# next phase only after that step is complete and checked. What a phase means to each command
# is decided in Resume-Work and nowhere else.
#
#   backup:dump, update:pull, update:backup, restore:save    nothing was changed yet
#   update:switch                                            files may be mixed, data unchanged
#   update:start, update:rollback_save                       the new version may have written data
#   restore:import, update:rollback_import                   data is mixed, no app container exists
#   restore:start, update:rollback_start                     import complete, the app may have run

$Unchanged = '^(backup:dump|update:pull|update:backup|restore:save)$'

function Get-WorkName { return "$($J.OP):$($J.PHASE)" }
function Reset-Journal { foreach ($k in $JournalKeys) { $J[$k] = '' } }

function Write-Journal {
    $lines = @('JOURNAL_SCHEMA=2') + @($JournalKeys | ForEach-Object { "$_=$($J[$_])" }) + 'JOURNAL_END=1'
    Write-File (InFolder '.librechat-journal') (($lines -join "`n") + "`n")
    $Lc.JournalLive = $true
}

function Enter-Phase {
    param([string]$Phase, [string]$Step = '')
    $J.PHASE = $Phase
    $J.STEP = $Step
    Write-Journal
    if ($Phase -like '*start') { Publish-ComposeFile }
}

# While the app must not run (switch and import), docker-compose.yml is not in the folder, only
# docker-compose.yml.next. So a plain "docker compose up" cannot start it either.
function Publish-ComposeFile {
    $base = InFolder 'docker-compose.yml'
    if (Test-File "$base.next") { Move-Over "$base.next" $base }
}

function Clear-Journal {
    Remove-File (InFolder '.librechat-journal')
    $Lc.JournalLive = $false
}

# Returns ok, none, or unknown when it cannot be understood.
function Read-Journal {
    Reset-Journal
    $path = InFolder '.librechat-journal'
    if (-not (Test-Path -LiteralPath $path)) { return 'none' }
    try { $lines = [System.IO.File]::ReadAllLines($path) } catch { return 'unknown' }
    $seen = @()
    foreach ($line in $lines) {
        $key, $val = $line -split '=', 2
        if ($JournalKeys -ccontains $key -and $null -ne $val) { $J[$key] = $val; $seen += $key } else { $seen += $line }
    }
    foreach ($k in (@('JOURNAL_SCHEMA=2', 'JOURNAL_END=1') + $JournalKeys)) { if ($seen -cnotcontains $k) { return 'unknown' } }

    $need = switch -Regex (Get-WorkName) {
        '^backup:dump$' { @('FROM_VERSION'); break }
        '^update:(pull|backup)$' { @('FROM_VERSION', 'TARGET_VERSION', 'FROM_PIN', 'TARGET_PIN'); break }
        '^update:(switch|start|rollback_save|rollback_import|rollback_start)$' {
            @('FROM_VERSION', 'TARGET_VERSION', 'FROM_PIN', 'TARGET_PIN', 'BACKUP_PATH', 'BACKUP_SHA256'); break
        }
        '^restore:(save|import|start)$' { @('TARGET_VERSION', 'TARGET_PIN', 'BACKUP_PATH', 'BACKUP_SHA256'); break }
        default { return 'unknown' }
    }
    if ($J.PHASE -match 'import$|^rollback_start$' -and $J.EMPTY_TARGET -ne '1') { $need = @($need) + @('SAFETY_BACKUP', 'SAFETY_SHA256') }
    foreach ($k in $need) { if (-not $J[$k]) { return 'unknown' } }
    foreach ($k in @('FROM_PIN', 'TARGET_PIN', 'BACKUP_SHA256', 'SAFETY_SHA256')) { if ($J[$k] -and $J[$k] -cnotmatch '^[0-9a-f]{64}$') { return 'unknown' } }
    foreach ($svc in @("$($J.ORIG_RUNNING) $($J.STARTED_DB)" -split ' ' | Where-Object { $_ })) { if ($AllServices -cnotcontains $svc) { return 'unknown' } }
    if ($J.TIMEOUT -notmatch '^[0-9]{0,5}$') { return 'unknown' }
    return 'ok'
}

function Show-UnknownJournal {
    Write-ErrLine "The file $(InFolder '.librechat-journal') describes unfinished work that this command does not understand."
    Write-Info 'It was kept and nothing was changed. Run the installer again to renew the command. In PowerShell, run:'
    Write-Info "  $(Format-InstallerLine)"
    Write-Info "Then look at the result of: $(Format-Inline 'doctor')"
    Write-Info "If this message stays, keep the file and $(InFolder 'backups'), and ask for help first."
}

# The data in the safety copy belongs to this version.
function Get-SafetyVersion {
    if ($J.OP -eq 'update') { return $J.TARGET_VERSION }
    if ($J.FROM_VERSION) { return $J.FROM_VERSION }
    return 'unknown'
}

# The file is there and is the one that was recorded, checked right now.
function Test-Archive { param([string]$Path, [string]$Sha) return ($Sha -and (Test-File $Path) -and (Get-FileSha256 $Path) -eq $Sha) }
function Test-Safety { return (Test-Archive $J.SAFETY_BACKUP $J.SAFETY_SHA256) }

# These two are the only messages that offer older data, so a damaged copy is never offered.
function Show-Safety {
    if ($J.CONFIG_COPY) { Write-Info "Copy of your settings from before: $($J.CONFIG_COPY)" }
    if (-not $J.SAFETY_BACKUP) { return }
    if (Test-Safety) { Write-Info "Safety copy of the data from before (LibreChat $(Get-SafetyVersion)): $($J.SAFETY_BACKUP)" }
    else { Write-Info "Warning: the safety copy is missing or damaged. It must be at: $($J.SAFETY_BACKUP)" }
}

function Show-UpdateBackup {
    if (Test-Archive $J.BACKUP_PATH $J.BACKUP_SHA256) { Write-Info "Backup from before the update: $($J.BACKUP_PATH)" }
    else { Write-Info "Warning: the backup from before the update is missing or damaged: $($J.BACKUP_PATH)" }
}

# Says what is unfinished, where the safety copy is and which command goes on.
function Show-Journal {
    $update = "Unfinished update from $($J.FROM_VERSION) to $($J.TARGET_VERSION)"
    $next = ''
    Write-Info ''
    switch -Regex (Get-WorkName) {
        $Unchanged { Write-Info "Unfinished $($J.OP): nothing was changed yet, but services may be stopped."; $next = Format-CliLine 'start'; break }
        'switch$' { Write-Info "${update}: the new version never ran and your data was not changed."; break }
        '^update:(start|rollback_save)$' { Write-Info "${update}: the new version may already have run, and none of your data was replaced."; break }
        'import$' { Write-Info "Unfinished $($J.OP): the data is only partly replaced, so LibreChat stays stopped until this is finished."; break }
        'start$' { Write-Info "Unfinished $($J.OP): all data is in place. Only the check that LibreChat runs is missing."; break }
    }
    Show-Safety

    $change = $J.FROM_VERSION -ne $J.TARGET_VERSION
    $override = $J.BACKUP_OVERRIDE -eq '1'
    $more = @()
    if ($Lc.WithoutSafety) { $more += '--without-safety-copy'; $change = $true }
    if ($J.TIMEOUT -and $J.TIMEOUT -ne '180') { $more += @('--timeout', $J.TIMEOUT) }
    if ($J.PHASE -match 'import$' -and -not (Test-Archive $J.BACKUP_PATH $J.BACKUP_SHA256)) {
        if (Test-Safety) {
            Write-Info "The archive $($J.BACKUP_PATH) is gone or was changed. The safety copy is complete and brings back LibreChat $(Get-SafetyVersion)."
            $next = Format-RestoreLine $J.SAFETY_BACKUP $true $override $more
        } else { Write-Info "The archive is gone or was changed. Put the original back first: $($J.BACKUP_PATH)" }
    }
    if (-not $next -and $J.OP -eq 'update' -and -not $Lc.WithoutSafety) {
        if ($J.YES -eq '1') { $more = @('--yes') + $more }
        $next = Format-CliLine 'update' $more
    }
    if (-not $next) { $next = Format-RestoreLine $J.BACKUP_PATH $change $override $more }
    Write-Info (Format-Run 'To continue' $next)
}

# Unfinished work that leaves no doubt about the installed version, or none at all.
function Test-VersionCertain {
    $state = Read-Journal
    return ($state -eq 'none' -or ($state -eq 'ok' -and (Get-WorkName) -match $Unchanged))
}

# For the commands that only read.
function Show-AnyJournal {
    switch (Read-Journal) { 'ok' { Show-Journal } 'unknown' { Show-UnknownJournal } }
}

# Stops databases that ran only for a dump and starts what ran before. The databases stay when somebody
# started LibreChat or a command of their own meanwhile, because that uses them.
function Restore-Running {
    if ($J.STARTED_DB -and -not (@(Get-ContainerId $AppServices) + @(Get-ForeignRun))) { Stop-Container ($J.STARTED_DB -split ' ') }
    if ($J.ORIG_RUNNING) { Start-Container ($J.ORIG_RUNNING -split ' ') }
}

function Undo-Work {
    Restore-Running
    Remove-File @((InFolder 'pin.env.next'), (InFolder 'docker-compose.yml.next'), (InFolder 'docker-compose.pin.yml.next'))
    Clear-Journal
}

# Runs at the end of every command, also after Ctrl+C.
function Complete-Command {
    if ($Lc.ExitCode -ne 0 -and $Lc.JournalLive) {
        $explain = $true
        if ((Get-WorkName) -match $Unchanged) {
            try {
                Undo-Work
                $explain = $false
                try { Update-Running; $now = $Lc.Running -join ' ' } catch { $now = 'not known' }
                if ($now -ceq $J.ORIG_RUNNING) { Write-Info "Your data was not changed. Running again as before: $(if ($now) { $now } else { 'nothing was running' })." }
                else { Write-Info "Your data was not changed. Running now: $(if ($now) { $now } else { 'nothing' })." }
            } catch { Write-ErrLine "$($_.Exception.Message)" }
        }
        if ($explain) { Show-Journal }
    }
    foreach ($path in $Lc.WorkDirs) { Remove-WorkFolder $path }
    if ($Lc.Lock) {
        # Refused before Remove-OldWork: the old lock file comes back as it was.
        if ($Lc.OldLock) { Write-Lock $Lc.OldLock }
        $Lc.Lock.Dispose()
    }
}

# ---------------------------------------------------------------- lock

# The system keeps the lock while this process lives, so a killed command never leaves one.
function Lock-Install {
    $path = InFolder '.librechat.lock'
    try { $Lc.Lock = [System.IO.File]::Open($path, 'OpenOrCreate', 'ReadWrite', $(if ($OnWindows) { 'Read' } else { 'None' })) }
    catch [System.IO.IOException] { throw "Another LibreChat command is running (lock: $path)." }
    $bytes = New-Object byte[] $Lc.Lock.Length
    [void]$Lc.Lock.Read($bytes, 0, $bytes.Length)
    $Lc.OldLock = $Utf8.GetString($bytes)
    Write-Lock ((@("PID=$PID") + @($Lc.OldLock -split '\n' | Where-Object { $_ -match '^WORK=' }) -join "`n") + "`n")
    $Lc.Spool[$Lc.Dir] = New-WorkFolder
}

# The new text goes over the old one before the file gets shorter, so a kill loses no record.
function Write-Lock {
    param([string]$Text)
    $bytes = $Utf8.GetBytes($Text)
    $Lc.Lock.Position = 0
    $Lc.Lock.Write($bytes, 0, $bytes.Length)
    $Lc.Lock.Flush($true)
    $Lc.Lock.SetLength($bytes.Length)
}

# Removes the folders of a killed command. Only after Assert-Place: the lock file of a copied install
# names folders of the original.
function Remove-OldWork {
    foreach ($item in (Get-Leftover $Lc.OldLock)) { Remove-WorkFolder $item }
    $Lc.OldLock = ''
    Write-Lock "PID=$PID`nWORK=$(Split-Path -Leaf $Lc.Spool[$Lc.Dir])`n"
}

# The folders that a lock file names. They can hold secrets.
function Get-Leftover {
    param([string]$Lock)
    foreach ($line in ($Lock -split '\n')) {
        if ($line -notmatch '^WORK=(.*\.librechat-work\.[0-9a-f]{8})$') { continue }
        $path = [System.IO.Path]::Combine($Lc.Dir, $Matches[1])
        if (Test-Path -LiteralPath $path) { $path }
    }
}

# ---------------------------------------------------------------- installed files

function Assert-Install {
    if (-not $Lc.Dir) { throw 'Name the install folder with --dir <path>.' }
    if (-not (Test-Path -LiteralPath $Lc.Dir -PathType Container)) { throw "Install directory does not exist: $($Lc.Dir)" }
    if (-not (Test-File (InFolder '.librechat-managed'))) { throw "$($Lc.Dir) is not managed by the LibreChat installer." }
    $Lc.Project = Read-EnvValue (InFolder '.librechat-managed') 'PROJECT_NAME'
    if ($Lc.Project -cnotmatch '^librechat-[0-9a-f]{8}$') { throw "$(InFolder '.librechat-managed') has no valid PROJECT_NAME line." }
}

# Two names can mean one folder. Our work folder is then in both. A command that only reads has none
# there and compares the names.
function Test-SameFolder {
    param([string]$Path)
    if ($Path.TrimEnd('\', '/') -eq $Lc.Dir) { return $true }
    return ($Lc.Spool.ContainsKey($Lc.Dir) -and (Test-Path -LiteralPath (Join-Path $Path (Split-Path -Leaf $Lc.Spool[$Lc.Dir]))))
}

# Compares this folder with the one that the containers and the marker file name. Sets OldDirs to
# the other folders, and CopyOf when one of them still holds this install.
function Find-Origin {
    $Lc.OldDirs = @(); $Lc.CopyOf = ''
    $list = @(Read-EnvValue (InFolder '.librechat-managed') 'FOLDER')
    $list += (Invoke-Docker @('ps', '-a', '--filter', "label=com.docker.compose.project=$($Lc.Project)", '--format', '{{.Label "com.docker.compose.project.working_dir"}}') `
            -Must 'Could not ask Docker for the containers of this install. Nothing was changed.').Lines
    foreach ($dir in $list) {
        if (-not $dir -or $Lc.OldDirs -contains $dir -or (Test-SameFolder $dir)) { continue }
        $Lc.OldDirs += $dir
        if ((Read-EnvValue (Join-Path $dir '.librechat-managed') 'PROJECT_NAME') -ceq $Lc.Project) { $Lc.CopyOf = $dir }
    }
}

# A copy would work on the containers of the original, so it is refused. In a moved folder the stored
# paths are corrected. An old folder without the marker file does not count: Docker makes the missing
# folders of a container again.
function Assert-Place {
    Find-Origin
    if ($Lc.CopyOf) {
        throw "$($Lc.Dir) is a copy of $($Lc.CopyOf) and would work on the containers and data of the original. Nothing was changed. Use the original: --dir $(Format-Argument $Lc.CopyOf)"
    }
    Remove-OldWork
    if (-not $Lc.OldDirs) { return }
    foreach ($dir in $Lc.OldDirs) {
        Write-Info "This install was moved from $dir to $($Lc.Dir). Correcting the stored paths..."
        $note = Read-ArchiveNote
        if ($note.Path) { Save-ArchiveNote (Get-MovedPath $note.Path $dir) $note.Sha }
        if ((Read-Journal) -eq 'ok') {
            foreach ($k in @('BACKUP_PATH', 'SAFETY_BACKUP', 'CONFIG_COPY')) { $J[$k] = Get-MovedPath $J[$k] $dir }
            Write-Journal
            $Lc.JournalLive = $false
        }
        if ($installedFile -and $DefaultInstallDir -eq $dir) { Install-Command ([System.IO.File]::ReadAllText($PSCommandPath).TrimEnd()) }
    }
    Write-Marker
}

function Get-MovedPath {
    param([string]$Path, [string]$Old)
    $start = $Old.TrimEnd('\', '/') + [System.IO.Path]::DirectorySeparatorChar
    if ($Path.StartsWith($start, [StringComparison]::OrdinalIgnoreCase)) { return (InFolder $Path.Substring($start.Length)) }
    return $Path
}

function Write-Marker { Write-File (InFolder '.librechat-managed') "MANAGED_BY=librechat-installer`nINSTALL_SCHEMA=1`nPROJECT_NAME=$($Lc.Project)`nFOLDER=$($Lc.Dir)`n" }

# For every command that can change something.
function Open-Install { Assert-Install; Assert-Docker; Lock-Install; Assert-Place }

# Only the six pinned services and images may come from the base and pin files.
function Assert-Image {
    param([hashtable]$Pin, [string]$EnvFile, [string]$Base, [string]$PinFile)
    $found = @{}
    foreach ($what in @('--services', '--images')) {
        $found[$what] = (Invoke-Docker (Get-ComposeArgument @('--profile', '*', 'config', $what) $EnvFile $Base $PinFile '') -Must "Docker Compose cannot read $Base.").Lines
    }
    foreach ($svc in $found['--services']) { if ($AllServices -cnotcontains $svc) { throw "$Base has a service that does not belong to LibreChat: $svc" } }
    foreach ($svc in $AllServices) { if ($found['--services'] -cnotcontains $svc) { throw "$Base has no service $svc." } }
    $known = @($AllServices | ForEach-Object { $Pin[$ImageRepos[$_][0]] })
    foreach ($image in $found['--images']) { if ($known -cnotcontains $image) { throw "$Base uses an image that is not in the pin: $image" } }
}

# The last archive that was made from this install or restored into it: only that one is known to
# hold the .env, and so the keys, of the data that is installed now.
function Save-ArchiveNote { param([string]$Path, [string]$Sha) Write-File (InFolder '.librechat-last-archive') "$Path`n$Sha`n" }
function Read-ArchiveNote {
    $file = InFolder '.librechat-last-archive'
    $lines = @(if (Test-File $file) { [System.IO.File]::ReadAllLines($file) }) + @('', '')
    return [PSCustomObject]@{ Path = $lines[0]; Sha = $lines[1] }
}

function Stop-ForRepair {
    param([string]$Reason, [switch]$FromArchive)
    $line = Format-CliLine 'repair'
    $hint = ''
    if ($FromArchive) {
        $note = Read-ArchiveNote
        $line = Format-CliLine 'repair' @('--from', $(if (Test-Archive $note.Path $note.Sha) { $note.Path } else { 'C:\path\to\your-backup.zip' }))
        $hint = "The file must come from a backup of the data that is installed now, because its .env holds the keys for this data.`n"
    }
    throw "$Reason Nothing was changed.`n$hint$(Format-Run 'To repair the installation' $line)`nThen run your command again."
}

# The installed files must be complete and belong together. Returns the pin.
# The pin's Compose file is written again to its place, or to another file for a command that only reads.
function Assert-InstalledFile {
    param([string]$PinFile = (InFolder 'docker-compose.pin.yml'))
    foreach ($name in @('.env', 'pin.env')) { if (-not (Test-File (InFolder $name))) { Stop-ForRepair "$(InFolder $name) is missing." -FromArchive } }
    try { $pin = Read-Pin (InFolder 'pin.env') }
    catch {
        if ("$_" -match 'newer librechat command') { throw }
        Stop-ForRepair "$(InFolder 'pin.env') cannot be used ($_)." -FromArchive
    }
    $base = InFolder 'docker-compose.yml'
    if (-not (Test-File $base)) { Stop-ForRepair "$base is missing." }
    if ((Get-FileSha256 $base) -ne $pin.COMPOSE_SHA256) {
        Stop-ForRepair "$base was changed and does not match pin.env. Your own settings belong in docker-compose.override.yml."
    }
    if ((Read-EnvValue (InFolder '.env') 'COMPOSE_PROJECT_NAME') -cne $Lc.Project) { Stop-ForRepair "COMPOSE_PROJECT_NAME in $(InFolder '.env') is not $($Lc.Project)." }
    Write-PinCompose $pin $PinFile
    Assert-Image $pin (InFolder '.env') $base $PinFile
    return $pin
}

# Installs an .env and keeps the values that belong to this computer and install. The override file can
# have another name than in Source or be missing, and plain "docker compose" reads COMPOSE_FILE.
function Install-EnvFile {
    param([string]$Source)
    $keep = [ordered]@{ COMPOSE_PROJECT_NAME = $Lc.Project }
    foreach ($k in @('UID', 'GID')) { $val = Read-EnvValue (InFolder '.env') $k; $keep[$k] = if ($val) { $val } else { '1000' } }
    $have = Get-OverrideFile
    $was = Read-EnvValue $Source 'COMPOSE_FILE'
    # Every entry is read together with the separator before it, so the other ones stay as they are.
    $name = if ($have) { '$1' + (Split-Path -Leaf $have) } else { '' }
    $files = ";$was" -creplace '([:;])docker-compose\.override\.ya?ml(?=[:;]|$)', $name -replace '^[:;]'
    if ($files -cne $was) { $keep.COMPOSE_FILE = $files }
    Set-EnvValue $Source (InFolder '.env') $keep
}

# Makes the installed files complete again. Changes no data and starts nothing.
# A missing .env comes from the backup. The project name is corrected.
function Repair-EnvFile {
    param($Backup = $null)
    if (-not (Test-File (InFolder '.env'))) {
        if (-not $Backup) { Stop-ForRepair "$(InFolder '.env') is missing." -FromArchive }
        Install-EnvFile (Join-Path $Backup.Stage 'env')
        Write-Info 'Took .env from the backup.'
    } elseif ((Read-EnvValue (InFolder '.env') 'COMPOSE_PROJECT_NAME') -cne $Lc.Project) {
        Install-EnvFile (InFolder '.env')
        Write-Info 'Corrected COMPOSE_PROJECT_NAME in .env.'
    }
}

# repair --from: the backup must hold the keys of the data that is installed now.
function Assert-RepairSource {
    param([string]$Path, [string]$Sha)
    $note = Read-ArchiveNote
    if ($Sha -eq $note.Sha) { return }
    if (Test-Archive $note.Path $note.Sha) {
        throw "$Path is not the last backup of this install, so its keys may not fit the data. Nothing was changed. Use this one: $($note.Path)"
    }
    if ($Path -eq $note.Path) {
        throw "$Path was changed after it was recorded, so its keys may not fit the data. Nothing was changed. Put the original back, or use another backup of this data."
    }
    Write-Info "Warning: the last recorded backup is gone, so it cannot be checked that the keys in $Path fit the data."
}

function Repair-InstalledFile {
    param($Backup = $null)
    # Both files are found before one of them is written.
    if (-not (Test-File (InFolder '.env')) -and -not $Backup) { Stop-ForRepair "$(InFolder '.env') is missing." -FromArchive }
    $work = New-WorkFolder
    $right = ''
    if (-not (Get-PinId (InFolder 'pin.env'))) {
        # The right pin is the one of the LibreChat image that this install already uses.
        $id = @(Get-ContainerId 'api' -All)
        if (-not $id) {
            throw "pin.env is missing or damaged, and no LibreChat container shows which version the data belongs to. Nothing was changed. Put your own copy of pin.env back into $($Lc.Dir)."
        }
        $image = (Invoke-Docker @('inspect', '--format', '{{.Config.Image}}', $id[0])).Text.Trim()
        Write-File (Join-Path $work 'pin.env') "$DefaultPinEnv`n"
        $list = @((InFolder 'pin.previous.env'), (Join-Path $work 'pin.env'))
        if ($Backup) { $list = @(Join-Path $Backup.Stage 'pin.env') + $list }
        $right = $list | Where-Object { (Get-PinId $_) -and (Read-Pin $_).IMAGE_API -eq $image } | Select-Object -First 1
        if (-not $right) { throw "No matching pin.env was found (LibreChat image in use: $image). Nothing was changed. Use a backup of that version with --from." }
    }
    Repair-EnvFile $Backup
    if ($right) {
        Copy-File $right (InFolder 'pin.env')
        Write-Info "Took pin.env for LibreChat $(Get-PinVersion)."
    }
    $pin = Read-Pin (InFolder 'pin.env')

    $base = InFolder 'docker-compose.yml'
    if (-not (Test-File $base) -or (Get-FileSha256 $base) -ne $pin.COMPOSE_SHA256) {
        $new = Join-Path $work 'docker-compose.yml'
        Get-VerifiedFile $pin 'docker-compose.yml' $pin.COMPOSE_SHA256 $new
        if (Test-File $base) {
            $aside = "$base.edited-$(Get-Timestamp)"
            [System.IO.File]::Move($base, $aside)
            Write-Info "Your changed docker-compose.yml was kept as $aside"
            Write-Info 'Put your own settings in docker-compose.override.yml instead.'
        }
        Copy-File $new $base
        Write-Info "Installed the original docker-compose.yml of LibreChat $($pin.RELEASE_VERSION)."
    }
    [void](Assert-InstalledFile)
}

function New-DataFolder { New-Folder @('images', 'uploads', 'logs', 'skill', 'backups' | ForEach-Object { InFolder $_ }) }

# ---------------------------------------------------------------- checks before a backup or restore

# Names the override file that is there, because a second one could win over it.
function Get-BundledAdvice {
    $file = Get-OverrideFile
    $file = if ($file) { Split-Path -Leaf $file } else { 'docker-compose.override.yml' }
    return "For the bundled one, open $file in $($Lc.Dir). Under environment of the service api, set MONGO_URI to mongodb://mongodb:27017/LibreChat (an env_file is not enough), and take out extra_hosts for mongodb. If that is not enough, move the file away."
}

# Reads the lines "URI MONGO_URI=<address>" and "HOST <name>=<address>" of the service api. Goes on only for
# one address with one host, the bundled MongoDB, and when no HOST line leads that name somewhere else.
# One message for every other case. It never shows the address or what Compose said: both can hold a password.
function Assert-Bundled {
    param([int]$ExitCode, [string[]]$Fact)
    $moved = @($Fact | Where-Object { $_ -cmatch '^HOST ' } | ForEach-Object { ($_.Substring(5).TrimStart('"', "'") -split '[=:]')[0] })
    $uri = @($Fact | Where-Object { $_ -and $_ -cnotmatch '^HOST ' })
    if ($ExitCode -eq 0 -and $uri.Count -eq 1 -and $uri[0] -cmatch '^URI MONGO_URI=mongodb://(?:[^/?@]*@)?((?:chat-)?mongodb)(?::27017)?(?:[/?][^@]*)?$' -and $moved -notcontains $Matches[1]) { return }
    $text = 'It is not certain that LibreChat uses the bundled MongoDB, and only that one can be saved and replaced here. No data was changed.' +
    "`nAn external database needs its own backup." +
    "`n$(Get-BundledAdvice)" +
    "`nIf you used --use-backup-override, the file in the backup counts. Leave out that option."
    # With unfinished work the end of the command names the next one.
    if (-not $Lc.JournalLive) { $text += "`nThen start LibreChat with the new settings and run your command again. $(Format-Run 'To start it' (Format-CliLine 'start'))" }
    throw $text
}

# What is about to be saved: the settings that the LibreChat container really has, also when it is stopped.
function Assert-Container {
    $format = '{{range .Config.Env}}{{if eq (index (split . "=") 0) "MONGO_URI"}}URI {{println .}}{{end}}{{end}}{{range .HostConfig.ExtraHosts}}HOST {{println .}}{{end}}'
    foreach ($id in @(Get-ContainerId 'api' -All)) {
        $seen = Invoke-Docker @('inspect', '--format', $format, $id)
        Assert-Bundled $seen.ExitCode $seen.Lines
    }
}

# False, with a warning, when the started LibreChat may use another database. This is no refusal: the work is
# done, and only a start brings new settings into use.
function Test-StartedBundled {
    param([string]$Version, [string]$Data)
    try { Assert-Container; return $true } catch { Write-Verbose "$_" }
    Write-Info "Warning: LibreChat $Version is running, but it may use another database. $Data is in the bundled MongoDB."
    Write-Info 'If you want the other one, it needs its own backup.'
    Write-Info (Get-BundledAdvice)
    Write-Info "Then start LibreChat with the new settings. $(Format-Run 'To start it' (Format-CliLine 'start'))"
    return $false
}

# What will run, as Compose itself resolves these files in this folder. The output holds every key, so it
# stays in memory.
function Assert-Setting {
    param([string]$Folder, [string]$EnvFile, [string]$Base, [string]$PinFile, [string]$Override, [string[]]$More = @())
    $seen = Invoke-Docker (Get-ComposeArgument ($More + @('--project-directory', $Folder, 'config')) $EnvFile $Base $PinFile $Override)
    $top = ''; $service = ''; $key = ''
    $fact = @(foreach ($line in ($seen.Text -split '\r?\n')) {
            if ($line -match '^[^ ]') { $top = $line }
            elseif ($line -match '^  [^ ]') { $service = $line }
            elseif ($line -match '^    [^ -]') { $key = $line }
            elseif (-not $line -or $top -cne 'services:' -or $service -cne '  api:') { continue }
            elseif ($key -ceq '    environment:' -and $line -cmatch '^      MONGO_URI: ') { "URI MONGO_URI=$($line.Substring(17))" }
            elseif ($key -ceq '    extra_hosts:') { "HOST $($line -replace '^ +(- )?')" }
        })
    Assert-Bundled $seen.ExitCode $fact
}

# The same for files that are not in place yet. One more env_file is read last, so only "environment" can name
# the database: an import can replace what every other env_file holds.
function Assert-NextSetting {
    param([string]$Folder, [string[]]$File)
    $work = New-WorkFolder
    $name = 'unknown.env'
    if ($Folder -eq $Lc.Dir) { $name = "$(Split-Path -Leaf $work)/$name" }
    Write-File (Join-Path $Folder $name) "MONGO_URI=unknown`n"
    Write-File (Join-Path $work 'next.yml') "services:`n  api:`n    env_file:`n      - $name`n"
    Assert-Setting $Folder @File -More @('-f', (Join-Path $work 'next.yml'))
}

# What will run after the import of an unpacked backup.
function Assert-Restored {
    param([string]$Stage, [string]$Override)
    $folder = if (Test-File (InFolder '.env')) { $Lc.Dir } else { $Stage }
    $files = @((Join-Path $Stage '.env'), (Join-Path $Stage 'docker-compose.yml'), (Join-Path $Stage 'docker-compose.pin.yml'), $Override)
    Assert-NextSetting $folder $files
    $apart = Find-Apart $folder @files
    if ($apart -eq '?') { Write-Info 'Warning: it is not known whether this restore puts back images and uploads. If your settings name other folders for them, put those back yourself.' }
    elseif ($apart) { Write-Info "Warning: this restore does not put back $apart. Your settings keep them outside $($Lc.Dir). Put them back yourself." }
}

# Follows links in every part of a path, also the junctions of Windows.
function Resolve-Link {
    param([string]$Path, [int]$Depth = 0)
    $full = [System.IO.Path]::GetFullPath($Path).TrimEnd('\', '/')
    $part = $full; $rest = ''
    while ($part -and $Depth -lt 20) {
        $item = Get-Item -LiteralPath $part -Force -ErrorAction SilentlyContinue
        $parent = Split-Path -Parent $part
        if ($item -and ($item.Attributes -band [System.IO.FileAttributes]::ReparsePoint) -and $item.Target) {
            $target = [System.IO.Path]::Combine($parent, @($item.Target)[0])
            return Resolve-Link $(if ($rest) { Join-Path $target $rest } else { $target }) ($Depth + 1)
        }
        $leaf = Split-Path -Leaf $part
        $rest = if ($rest) { Join-Path $leaf $rest } else { $leaf }
        $part = $parent
    }
    return $full
}

# Reads a path as Compose writes it. '?' when that is not possible.
function ConvertFrom-ComposePath {
    param([string]$Text)
    if ($Text -match "^'") { $Text = $Text.Substring(1, $Text.Length - 2).Replace("''", "'") }
    elseif ($Text -match '^"') {
        $escape = '\\(U[0-9A-Fa-f]{8}|u[0-9A-Fa-f]{4}|x[0-9A-Fa-f]{2}|["\\t])'
        $Text = $Text.Substring(1, $Text.Length - 2)
        if (($Text -creplace $escape) -match '\\') { return '?' }
        $Text = [regex]::Replace($Text, $escape, {
                param($Escape)
                $code = $Escape.Groups[1].Value
                if ($code.Length -gt 1) { return [char]::ConvertFromUtf32([Convert]::ToInt32($code.Substring(1), 16)) }
                if ($code -ceq 't') { return "`t" }
                return $code
            })
    }
    return $Text.Replace('$$', '$')
}

# Returns which of images and uploads LibreChat does not keep in this install, as Compose resolves these files in
# this folder, or '?' when that is not known. A service of our own shows how Compose writes the right folders.
# The output holds every key, so it stays in memory.
function Find-Apart {
    param([string]$Folder, [string]$EnvFile, [string]$Base, [string]$PinFile, [string]$Override)
    $paths = [ordered]@{ images = '/app/client/public/images'; uploads = '/app/uploads' }
    $file = Join-Path (New-WorkFolder) 'folders.yml'
    Write-File $file "services:`n  librechat-folders:`n    image: none`n    volumes:`n      - ./images:$($paths.images)`n      - ./uploads:$($paths.uploads)`n"
    $seen = Invoke-Docker (Get-ComposeArgument @('-f', $file, '--project-directory', $Folder, 'config') $EnvFile $Base $PinFile $Override)
    if ($seen.ExitCode -ne 0) { return '?' }
    $right = @{}; $mounts = @(); $top = ''; $service = ''; $key = ''; $source = ''
    foreach ($line in ($seen.Text -split '\r?\n')) {
        if ($line -match '^[^ ]') { $top = $line; continue }
        if ($line -match '^  [^ ]') { $service = $line; continue }
        if ($line -match '^    [^ -]') { $key = $line; continue }
        if ($top -cne 'services:' -or $key -cne '    volumes:') { continue }
        if ($line -match '^      - ') { $source = ''; $line = $line -replace '^      - ', '        ' }
        if ($line -cmatch '^        source: (.*)$') { $source = $Matches[1] }
        elseif ($line -cmatch '^        target: (.*)$') {
            $target = ConvertFrom-ComposePath $Matches[1]
            if ($service -ceq '  librechat-folders:') { $right[$target] = $source }
            elseif ($service -ceq '  api:') {
                if ($target -notmatch '^/') { return '?' }
                $mounts += , @($target.TrimEnd('/'), $source)
            }
        }
    }
    $found = @()
    foreach ($name in $paths.Keys) {
        $path = $paths[$name]
        if (-not $right[$path]) { return '?' }
        $here = @($mounts | Where-Object { "$($_[0])/".StartsWith("$path/", [System.StringComparison]::Ordinal) })
        $apart = @($here | Where-Object { $_[0] -ceq $path }).Count -eq 0
        foreach ($mount in $here) {
            $rest = $mount[0].Substring($path.Length)
            if (-not $rest -and $mount[1] -ceq $right[$path]) { continue }
            # The same folder can be written in another way, or reached through a link.
            $place = ConvertFrom-ComposePath $mount[1]
            if ($place -ceq '?') { return '?' }
            $same = @("$(Join-Path $Folder $name)$rest", "$(InFolder $name)$rest") | ForEach-Object { Resolve-Link $_ }
            # PowerShell 5.1 throws on paths it cannot read. Those are never one of our own folders.
            try { $own = [System.IO.Path]::IsPathRooted($place) -and (Resolve-Link $place) -in $same } catch { $own = $false }
            if (-not $own) { $apart = $true }
        }
        if ($apart) { $found += $name }
    }
    return ($found -join ' and ')
}

function Find-InstalledApart { return (Find-Apart $Lc.Dir (InFolder '.env') (InFolder 'docker-compose.yml') (InFolder 'docker-compose.pin.yml') (Get-OverrideFile)) }

function Assert-Space {
    param([string]$Path, [int64]$NeedMb, [string]$Minimum = $env:LIBRECHAT_BACKUP_MIN_FREE_MB)
    if (-not $Minimum) { $Minimum = '512' }
    $need = [Math]::Max($NeedMb, [int64]$Minimum)
    $free = Get-FreeDiskMb $Path
    if ($free -ge 0 -and $free -lt $need) { throw "Not enough free disk space in $Path ($free MB free, at least $need MB needed)." }
}

function Get-BackupMb { return ((Get-SizeMb @((InFolder 'images'), (InFolder 'uploads'))) * 2 + 64) }

# Everything that would make a backup impossible, found before anything is stopped. Returns the pin.
function Assert-Savable {
    $pin = Assert-InstalledFile
    Assert-Container
    Assert-Setting $Lc.Dir (InFolder '.env') (InFolder 'docker-compose.yml') (InFolder 'docker-compose.pin.yml') (Get-OverrideFile)
    foreach ($dir in @('images', 'uploads')) {
        if (-not (Test-Path -LiteralPath (InFolder $dir))) { continue }
        $odd = Get-ChildItem -LiteralPath (InFolder $dir) -Recurse -Force | Where-Object { $_.Attributes -band [System.IO.FileAttributes]::ReparsePoint } | Select-Object -First 1
        if ($odd) { throw "Links cannot be backed up. Nothing was changed. Replace this one with a plain file: $($odd.FullName)" }
    }
    $Lc.Apart = Find-InstalledApart
    if ($Lc.Apart -eq '?') { Write-Info 'Warning: it is not known whether images and uploads will be in the backup. If your settings name other folders for them, save those separately.' }
    elseif ($Lc.Apart) { Write-Info "Warning: $($Lc.Apart) will not be in the backup. Your settings keep them outside $($Lc.Dir). Save them separately." }
    return $pin
}

# Names running services from the user's own override. They are never stopped here.
function Confirm-Extra {
    Assert-NoForeignRun
    Update-Running
    if (-not $Lc.Extra) { return }
    Write-Info "Warning: these services come from your own override file and keep running: $($Lc.Extra -join ' ')"
    Write-Info "If one of them writes to LibreChat's databases or folders now, that data can be lost or the copy can be mixed."
    if ($Lc.Yes) { return }
    if ([Console]::IsInputRedirected) { throw 'Stop these services first, or add --yes to go on. Nothing was changed.' }
    if ((Read-Answer 'Go on? [y/N]') -notmatch '^(y|yes)$') { throw 'Cancelled. Nothing was changed.' }
    $Lc.Yes = $true
}

# Anything of this install that a restore would replace. A Docker error is never "empty".
function Test-TargetData {
    $label = "label=com.docker.compose.project=$($Lc.Project)"
    if ((Invoke-Docker @('ps', '-aq', '--filter', $label) -Must 'Could not ask Docker for the containers of this install. Nothing was changed.').Lines) { return $true }
    if ((Invoke-Docker @('volume', 'ls', '-q', '--filter', $label) -Must 'Could not ask Docker for the volumes of this install. Nothing was changed.').Lines) { return $true }
    foreach ($dir in @('images', 'uploads')) {
        if ((Test-Path -LiteralPath (InFolder $dir)) -and (Get-ChildItem -LiteralPath (InFolder $dir) -Force | Select-Object -First 1)) { return $true }
    }
    return $false
}

# ---------------------------------------------------------------- archives

# Checks every name first. Unpacks only when a folder is given.
function Expand-Zip {
    param([string]$Path, [string]$Folder = '')
    $zip = [System.IO.Compression.ZipFile]::OpenRead($Path)
    try {
        foreach ($entry in $zip.Entries) { if ($entry.FullName -match '^[\\/]|[:\x00-\x1f]|(^|[\\/])\.\.([\\/]|$)') { throw "unsafe path $($entry.FullName)" } }
        if (-not $Folder) { return }
        New-Folder $Folder
        foreach ($entry in $zip.Entries) {
            $target = Join-Path $Folder $entry.FullName
            if ($entry.FullName -match '[\\/]$') { New-Folder $target; continue }
            New-Folder (Split-Path -Parent $target)
            [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $false)
            # On the disk before the journal can say that the import is complete.
            $stream = [System.IO.File]::OpenWrite($target)
            try { $stream.Flush($true) } finally { $stream.Dispose() }
        }
    } finally { $zip.Dispose() }
}

function Test-Gzip {
    param([string]$Path)
    $gz = New-Object System.IO.Compression.GZipStream([System.IO.File]::OpenRead($Path), [System.IO.Compression.CompressionMode]::Decompress)
    try {
        if ($gz.ReadByte() -lt 0) { return $false }
        $gz.CopyTo([System.IO.Stream]::Null)
        return $true
    } catch { return $false } finally { $gz.Dispose() }
}

# Unpacks into a private folder and accepts only a complete archive. Returns Stage, Sha and Pin.
# With -Unpack the folders in it are unpacked too, so that a name that is too long for Windows is
# found before anything is changed.
function Open-Archive {
    param([string]$Path, [string]$Hash = '', [string]$Folder = '', [switch]$Unpack)
    $bad = "The backup archive is not complete or was changed. Nothing was changed on this install. Archive: $Path. Reason:"
    if (-not (Test-File $Path)) { throw "Backup archive not found: $Path" }
    $sum = Get-FileSha256 $Path
    if ($Hash -and $sum -ne $Hash) { throw "$bad it is not the file that was recorded." }
    if (-not $Folder) { $Folder = New-WorkFolder }
    $stage = Join-Path $Folder 'stage'
    try { Expand-Zip $Path $stage } catch { throw "$bad it cannot be unpacked ($($_.Exception.Message))." }

    $manifest = Join-Path $stage 'manifest.env'
    if ((Read-EnvValue $manifest 'BACKUP_SCHEMA') -ne '1') { throw "$bad its manifest is missing or from another version." }
    $listed = @('manifest.env')
    foreach ($group in @($ArchiveFiles, $ArchiveOptional)) {
        foreach ($k in $group.Keys) {
            $file = Join-Path $stage $group[$k]
            $want = Read-EnvValue $manifest "SHA256_$k"
            if (-not $want -and $ArchiveOptional.Contains($k) -and -not (Test-Path -LiteralPath $file)) { continue }
            if (-not (Test-File $file) -or (Get-FileSha256 $file) -ne $want) { throw "$bad $($group[$k]) does not match the manifest." }
            $listed += $group[$k]
        }
    }
    foreach ($item in (Get-ChildItem -LiteralPath $stage -Force)) { if ($listed -cnotcontains $item.Name) { throw "$bad it holds a file that is not in the manifest: $($item.Name)" } }
    foreach ($name in @('images', 'uploads')) {
        try { Expand-Zip (Join-Path $stage "$name.zip") $(if ($Unpack) { Join-Path $stage $name } else { '' }) }
        catch { throw "$bad $name.zip cannot be used ($($_.Exception.Message))." }
    }
    foreach ($name in @('mongodb.archive.gz', 'vectordb.sql.gz', 'librechat-data.tar.gz')) { if (-not (Test-Gzip (Join-Path $stage $name))) { throw "$bad $name is damaged or empty." } }
    $tar = if ($OnWindows) { "$env:SystemRoot\System32\tar.exe" } else { 'tar' }
    $list = Invoke-Docker @('-tzf', (Join-Path $stage 'librechat-data.tar.gz')) -Program $tar
    $types = Invoke-Docker @('-tvzf', (Join-Path $stage 'librechat-data.tar.gz')) -Program $tar
    if ($list.ExitCode -ne 0 -or @($list.Lines | Where-Object { $_ -match '^/|(^|/)\.\.(/|$)' })) { throw "$bad librechat-data.tar.gz cannot be read or has unsafe paths." }
    # The tar of Windows shows a hard link as a plain file with this text behind it.
    if ($types.ExitCode -ne 0 -or @($types.Lines | Where-Object { $_ -notmatch '^[-d]' -or ($OnWindows -and $_ -match ' link to ') })) { throw "$bad librechat-data.tar.gz holds links or special files." }

    $pin = Read-Pin (Join-Path $stage 'pin.env')
    $base = Join-Path $stage 'docker-compose.yml'
    if ((Get-FileSha256 $base) -ne $pin.COMPOSE_SHA256) { throw "$bad docker-compose.yml does not match pin.env." }
    Assert-Docker $pin.MIN_COMPOSE_VERSION
    Copy-File (Join-Path $stage 'env') (Join-Path $stage '.env')
    Write-PinCompose $pin (Join-Path $stage 'docker-compose.pin.yml')
    Assert-Image $pin (Join-Path $stage '.env') $base (Join-Path $stage 'docker-compose.pin.yml')
    return [PSCustomObject]@{ Stage = $stage; Sha = $sum; Pin = $pin }
}

# After Suspend-Writer. The file appears under its name only when the finished archive has been
# unpacked and checked, and no writer was started meanwhile. Returns its SHA-256.
function New-Archive {
    param([string]$Path)
    if (Test-Path -LiteralPath $Path) { throw "The file already exists and was not replaced: $Path" }
    $parent = Split-Path -Parent $Path
    New-Folder $parent
    $work = New-WorkFolder $parent
    $payload = Join-Path $work 'payload'
    New-Folder $payload
    $pin = Read-Pin (InFolder 'pin.env')

    Write-Info 'Saving MongoDB...'
    [void](Invoke-Docker (Get-ComposeArgument @('exec', '-T', 'mongodb', 'mongodump', '--archive', '--gzip')) -OutFile (Join-Path $payload 'mongodb.archive.gz') -Must 'Saving MongoDB failed.')
    Write-Info 'Saving pgvector...'
    $dump = 'pg_dump -U "${POSTGRES_USER:-myuser}" -d "${POSTGRES_DB:-mydatabase}" --clean --if-exists --no-owner --no-privileges'
    [void](Invoke-Docker (Get-ComposeArgument @('exec', '-T', 'vectordb', 'sh', '-c', $dump)) -OutFile (Join-Path $payload 'vectordb.sql.gz') -Gzip -Must 'Saving pgvector failed.')
    Write-Info 'Saving files...'
    [void](Invoke-Docker (Get-JobArgument 'tar -C /app/data -czf - .') `
            -OutFile (Join-Path $payload 'librechat-data.tar.gz') -Must 'Saving the librechat-data volume failed.')
    foreach ($dir in @('images', 'uploads')) {
        New-Folder (InFolder $dir)
        [System.IO.Compression.ZipFile]::CreateFromDirectory((InFolder $dir), (Join-Path $payload "$dir.zip"))
    }
    Copy-File (InFolder '.env') (Join-Path $payload 'env')
    foreach ($name in (@('pin.env', 'docker-compose.yml') + @($ArchiveOptional.Values))) { if (Test-File (InFolder $name)) { Copy-File (InFolder $name) (Join-Path $payload $name) } }
    $lines = @('BACKUP_SCHEMA=1', "CREATED_AT=$(Get-Timestamp)", "RELEASE_VERSION=$($pin.RELEASE_VERSION)", "RELEASE_COMMIT=$($pin.RELEASE_COMMIT)")
    foreach ($group in @($ArchiveFiles, $ArchiveOptional)) {
        foreach ($k in $group.Keys) { $file = Join-Path $payload $group[$k]; if (Test-File $file) { $lines += "SHA256_$k=$(Get-FileSha256 $file)" } }
    }
    Write-File (Join-Path $payload 'manifest.env') (($lines -join "`n") + "`n")
    $zip = Join-Path $work 'archive.zip'
    [System.IO.Compression.ZipFile]::CreateFromDirectory($payload, $zip)
    Remove-Item -LiteralPath $payload -Recurse -Force

    Write-Info 'Checking the archive...'
    $sum = (Open-Archive $zip -Folder $work).Sha
    Set-PrivateAccess $zip
    $stream = [System.IO.File]::OpenWrite($zip)
    try { $stream.Flush($true) } finally { $stream.Dispose() }
    Assert-Paused
    [System.IO.File]::Move($zip, $Path)
    Remove-WorkFolder $work
    Save-ArchiveNote $Path $sum
    if (-not $Lc.Apart) { Write-Info "Archive is complete: $Path" } else {
        Write-Info "Archive is written and checked: $Path"
        if ($Lc.Apart -eq '?') { Write-Info 'It is not known whether images and uploads are in it. If your settings name other folders for them, save those separately.' }
        else { Write-Info "Not in it: $($Lc.Apart). Save them separately." }
    }
    return $sum
}

# ---------------------------------------------------------------- one engine for restore and rollback

# Stops the writers and saves the current data. Before an import the caller also removes the
# writers, so that nothing can write in between. Changes no data. Returns Path and Sha.
function New-SafetyCopy {
    param([string]$Label)
    $path = Join-Path (InFolder 'backups') "$Label-$(Get-Timestamp).zip"
    Write-Info 'Saving a safety copy of the current data...'
    Suspend-Writer
    $sum = New-Archive $path
    Assert-Paused
    return [PSCustomObject]@{ Path = $path; Sha = $sum }
}

# An install without data still has settings that a restore replaces. They are copied first, and
# nothing is started for it. Sets CONFIG_COPY.
function Copy-Setting {
    $dir = Join-Path (InFolder 'backups') "settings-$(Get-Timestamp)"
    foreach ($name in (@('.env', 'pin.env', 'docker-compose.yml') + @($ArchiveOptional.Values))) {
        if (-not (Test-File (InFolder $name))) { continue }
        try {
            New-Folder $dir
            Set-PrivateAccess $dir
            Copy-File (InFolder $name) (Join-Path $dir $name)
            if ((Get-FileSha256 (Join-Path $dir $name)) -ne (Get-FileSha256 (InFolder $name))) { throw 'the copy is not the same' }
        } catch { throw "Could not copy $name to $dir ($($_.Exception.Message)). Nothing was changed." }
        $J.CONFIG_COPY = $dir
    }
    if ($J.CONFIG_COPY) { Write-Info "Copy of your settings from before: $($J.CONFIG_COPY)" }
}

$EmptyMongo = 'const names = () => db.getMongo().getDBNames().filter((n) => ![''admin'', ''config'', ''local''].includes(n)); ' +
    'names().forEach((n) => db.getSiblingDB(n).dropDatabase()); ' +
    'if (names().length > 0) { throw new Error(''a database could not be removed''); }'
# The search index is not in the archive. This makes LibreChat build it again for the restored chats.
$ResetSearch = 'db.getMongo().getDBNames().filter((n) => ![''admin'', ''config'', ''local''].includes(n)).forEach((n) => ' +
    '[''messages'', ''conversations''].forEach((c) => db.getSiblingDB(n).getCollection(c)' +
    '.updateMany({ _meiliIndex: true }, { $set: { _meiliIndex: false, _meiliIndexAttempted: true } })));'
$EmptyPostgres = @(
    'DO $$ DECLARE s text; BEGIN'
    '  FOR s IN SELECT nspname FROM pg_namespace WHERE nspname !~ ''^pg_'' AND nspname <> ''information_schema'' LOOP'
    '    EXECUTE format(''DROP SCHEMA %I CASCADE'', s);'
    '  END LOOP;'
    'END $$;'
    'CREATE SCHEMA public;'
    'ALTER SCHEMA public OWNER TO pg_database_owner;'
    'COMMENT ON SCHEMA public IS ''standard public schema'';'
    'GRANT USAGE ON SCHEMA public TO PUBLIC;'
    ''
) -join "`n"

# Replaces configuration and data with the archive. The journal is in an import phase and the
# writers do not exist, so doing it again from the same archive is harmless.
function Import-Archive {
    param($Backup)
    $phase = if ($J.OP -eq 'update') { 'rollback_import' } else { 'import' }
    Assert-NoForeignRun
    Enter-Phase $phase 'config'
    $base = InFolder 'docker-compose.yml'
    if (Test-File $base) { Move-Over $base "$base.next" }
    $ids = @(Get-ContainerId $AppServices -All)
    if ($ids) {
        throw 'LibreChat was started by hand during the unfinished work. Going on would lose what it wrote since then, so nothing was changed now.' +
        "`nIf you need that data, open LibreChat and export it first. Then, or if you do not need it, run:`n  docker rm -f $($ids -join ' ')"
    }
    # Ends what a killed command may have left running, for example a mongorestore.
    Stop-Container ($AppServices + $DbServices)
    Remove-OwnJob

    Write-Info 'Replacing the configuration...'
    # Before .env, which names the override file.
    foreach ($name in $ArchiveOptional.Values) {
        if ($name -ne 'librechat.yaml' -and $J.BACKUP_OVERRIDE -ne '1') { continue }
        $file = Join-Path $Backup.Stage $name
        if (Test-File $file) { Copy-File $file (InFolder $name) }
        elseif ($name -ne 'librechat.yaml' -or $J.EMPTY_TARGET -ne '1') { Remove-File (InFolder $name) }
    }
    Install-EnvFile (Join-Path $Backup.Stage 'env')
    Save-ArchiveNote $J.BACKUP_PATH $J.BACKUP_SHA256
    Copy-File (Join-Path $Backup.Stage 'pin.env') (InFolder 'pin.env')
    Copy-File (Join-Path $Backup.Stage 'docker-compose.yml') "$base.next"
    Write-PinCompose $Backup.Pin (InFolder 'docker-compose.pin.yml')
    New-DataFolder
    [void](Invoke-Docker (Get-ComposeArgument (@('up', '-d') + $DbServices)) -Must 'The databases did not start.')
    Wait-Database

    Enter-Phase $phase 'mongodb'
    Write-Info 'Replacing MongoDB...'
    [void](Invoke-Docker (Get-ComposeArgument @('exec', '-T', 'mongodb', 'mongosh', '--quiet', '--eval', $EmptyMongo)) -Must 'MongoDB could not be emptied.')
    [void](Invoke-Docker (Get-ComposeArgument @('exec', '-T', 'mongodb', 'mongorestore', '--quiet', '--drop', '--archive', '--gzip')) `
            -InFile (Join-Path $Backup.Stage 'mongodb.archive.gz') -Must 'The MongoDB import failed.')
    [void](Invoke-Docker (Get-ComposeArgument @('exec', '-T', 'mongodb', 'mongosh', '--quiet', '--eval', $ResetSearch)) -Must 'The search index could not be reset.')

    Enter-Phase $phase 'pgvector'
    Write-Info 'Replacing pgvector...'
    # One transaction: either the old content or the complete new content.
    $psql = 'psql -q -v ON_ERROR_STOP=1 --single-transaction -U "${POSTGRES_USER:-myuser}" -d "${POSTGRES_DB:-mydatabase}"'
    [void](Invoke-Docker (Get-ComposeArgument @('exec', '-T', 'vectordb', 'sh', '-c', $psql)) `
            -InText $EmptyPostgres -InFile (Join-Path $Backup.Stage 'vectordb.sql.gz') -Gunzip -Must 'The pgvector import failed.')

    Enter-Phase $phase 'volume'
    Write-Info 'Replacing files...'
    # The archive brings the content, not who may read or run it. The volume itself keeps its mode.
    $unpack = 'm=$(stat -c %a /app/data) && find /app/data -mindepth 1 -delete && tar -C /app/data -xzf - || exit 1; chmod $m /app/data 2>/dev/null; ' +
        'find /app/data -mindepth 1 -maxdepth 1 -exec chmod -R u+rwX {} + && find /app/data -mindepth 1 -type d -exec chmod 00755 {} + && ' +
        'find /app/data -type f -exec chmod 644 {} + && sync'
    [void](Invoke-Docker (Get-JobArgument $unpack) `
            -InFile (Join-Path $Backup.Stage 'librechat-data.tar.gz') -Must 'The librechat-data import failed.')

    Enter-Phase $phase 'files'
    foreach ($dir in @('images', 'uploads')) {
        $new = Join-Path $Backup.Stage $dir
        New-Folder (InFolder $dir)
        Get-ChildItem -LiteralPath (InFolder $dir) -Force | Remove-Item -Recurse -Force
        Get-ChildItem -LiteralPath $new -Force | ForEach-Object { Move-Item -LiteralPath $_.FullName -Destination (InFolder $dir) }
    }
    Set-PrivateAccess $Lc.Dir
    Enter-Phase ($phase -replace 'import$', 'start')
}

# The import is complete: only start and check, never import.
function Start-Imported {
    $version = $J.TARGET_VERSION; $id = $J.TARGET_PIN
    if ($J.OP -eq 'update') { $version = $J.FROM_VERSION; $id = $J.FROM_PIN }
    Write-Info "Starting LibreChat $version..."
    if (-not (Start-AndCheck $id)) {
        Show-FailureHint
        throw "The data of LibreChat $version is in place, but LibreChat is not confirmed as running."
    }
    Remove-OldFile
    Clear-Journal
    if (Test-StartedBundled $version "The data from $($J.BACKUP_PATH)") {
        $text = "LibreChat $version is running with the data from $($J.BACKUP_PATH)"
        $apart = Find-InstalledApart
        if ($apart -eq '?') { $text += ', but it is not known whether it uses the images and uploads from there' }
        elseif ($apart) { $text += ", but without ${apart}: your settings keep them in another place" }
        Write-Info $text
    }
    Show-Safety
    if (Test-Safety) { Write-Info (Format-Run 'To bring that data back' (Format-RestoreLine $J.SAFETY_BACKUP ($J.FROM_VERSION -ne $J.TARGET_VERSION) ($J.BACKUP_OVERRIDE -eq '1'))) }
}

function Remove-OldFile {
    Remove-File @('pin.previous.env', 'docker-compose.previous.yml', 'pin.env.next', 'docker-compose.yml.next', 'docker-compose.pin.yml.next' | ForEach-Object { InFolder $_ })
}

# Before an import goes on: the recorded safety copy must still be there and unchanged.
function Assert-Safety {
    if ($J.EMPTY_TARGET -eq '1' -or $Lc.WithoutSafety -or (Test-Safety)) { return }
    $Lc.JournalLive = $false
    throw ("The safety copy is missing or damaged, so nothing was changed. It must be at: $($J.SAFETY_BACKUP)`n" +
        "Put the file back. Only if it is lost for good, continue without it. " +
        (Format-Run 'To do that' (Format-RestoreLine $J.BACKUP_PATH $true ($J.BACKUP_OVERRIDE -eq '1') @('--without-safety-copy'))))
}

# ---------------------------------------------------------------- resume

# What each command does with unfinished work (see the table above). Returns when the caller may
# do its own work. For restore it sets RestoreMode:
#   new     a restore of its own, with its question and safety copy
#   import  go on importing; the first safety copy stays recorded
#   start   the import of this archive is complete, only start and check
function Resume-Work {
    param([string]$Caller, [string]$Archive = '')
    $state = Read-Journal
    if ($state -eq 'none') { return }
    if ($state -eq 'unknown') { Show-UnknownJournal; Exit-Command 1 }
    if ($J.TIMEOUT -and $Lc.Timeout -eq 180) { $Lc.Timeout = [int]$J.TIMEOUT }
    $name = Get-WorkName
    if ($name -match $Unchanged) {
        Write-Info "The last $($J.OP) was interrupted before anything was changed. Putting the services back first..."
        try { Undo-Work } catch { Write-ErrLine "$($_.Exception.Message)"; Show-Journal; Exit-Command 1 }
        return
    }
    $Lc.JournalLive = $true
    if ($name -like '*start') { Publish-ComposeFile }
    switch -Regex ("${Caller}:$name") {
        '^update:update:switch$' { Restore-OldVersion; Exit-Command 1 }
        '^update:update:(start|rollback_save)$' {
            Write-Info "The update to $($J.TARGET_VERSION) was interrupted while the new version was starting. Checking that version first..."
            if (Start-AndCheck $J.TARGET_PIN) {
                Complete-Update
                Write-Info 'Everything written since then was kept.'
                [void](Test-StartedBundled $J.TARGET_VERSION 'The data of this install')
                Exit-Command 0
            }
            Show-FailureHint
            Undo-Update
            Exit-Command 1
        }
        '^update:update:rollback_import$' {
            Write-Info "Going on with the return to LibreChat $($J.FROM_VERSION)..."
            Assert-Safety
            $backup = Open-Archive $J.BACKUP_PATH $J.BACKUP_SHA256 -Unpack
            Assert-Restored $backup.Stage (Get-OverrideFile)
            Import-Archive $backup
            Start-Imported
            Exit-Command 1
        }
        '^update:update:rollback_start$' { Start-Imported; Exit-Command 1 }
        '^restore:update:(start|rollback_save)$' { $Lc.RestoreMode = 'new'; return }
        '^restore:(restore:import|update:rollback_import)$' { $Lc.RestoreMode = 'import'; return }
        '^restore:(restore:start|update:rollback_start)$' {
            $same = if (Test-File $Archive) { (Get-FileSha256 $Archive) -eq $J.BACKUP_SHA256 } else { $Archive -eq $J.BACKUP_PATH }
            $Lc.RestoreMode = if ($same) { 'start' } else { 'new' }
            return
        }
        default { throw "An unfinished $($J.OP) has to be completed first." }
    }
}

# The switch was interrupted. The new version never ran and the data is unchanged, so the complete
# old set of files goes back. Each file is taken from wherever it matches the recorded old pin.
function Restore-OldVersion {
    $version = $J.FROM_VERSION
    Write-Info "The update to $($J.TARGET_VERSION) was interrupted before the new version ran. Going back to $version..."
    $files = @{ Backup = $null }
    $oldPin = Find-OldFile $files 'pin.env' 'pin.previous.env' { param($Path) (Get-PinId $Path) -eq $J.FROM_PIN }
    $pin = Read-Pin $oldPin
    $hash = $pin.COMPOSE_SHA256
    $oldBase = Find-OldFile $files 'docker-compose.yml' 'docker-compose.previous.yml' { param($Path) (Test-File $Path) -and (Get-FileSha256 $Path) -eq $hash }
    if (-not (Test-File (InFolder '.env'))) { [void](Find-OldFile $files 'env' '.env' { param($Path) Test-File $Path }) }
    Repair-EnvFile $files.Backup
    if ($oldPin -ne (InFolder 'pin.env')) { Copy-File $oldPin (InFolder 'pin.env') }
    Write-PinCompose $pin (InFolder 'docker-compose.pin.yml')
    if ($oldBase -ne (InFolder 'docker-compose.yml')) { Copy-File $oldBase (InFolder 'docker-compose.yml') }
    [void](Assert-InstalledFile)
    Restore-Running
    if (($J.ORIG_RUNNING -split ' ') -contains 'api') {
        if (-not ((Test-RunningImage) -and (Wait-Ready))) { throw "The files of LibreChat $version are back, but it is not confirmed as running." }
        Write-Info "LibreChat $version is running again. Your data was not changed."
    } else { Write-Info "The files of LibreChat $version are back. It was not running before the update and was not started." }
    Remove-OldFile
    Clear-Journal
    Show-UpdateBackup
    Write-Info "To try the update again, run: $(Format-Inline 'update')"
}

# Installed file, kept old file, or the one in the checked backup: the first that passes the test.
function Find-OldFile {
    param([hashtable]$Files, [string]$Name, [string]$Previous, [scriptblock]$Test)
    foreach ($path in @((InFolder $Name), (InFolder $Previous))) { if (& $Test $path) { return $path } }
    if (-not $Files.Backup) {
        if (-not (Test-Archive $J.BACKUP_PATH $J.BACKUP_SHA256)) {
            throw "Cannot go back to LibreChat $($J.FROM_VERSION): $(InFolder $Previous) is missing or changed, and the backup $($J.BACKUP_PATH) is missing or damaged. Nothing was started. Put one of them back."
        }
        Write-Info "$Previous is missing. Taking it from the backup made before the update."
        $Files.Backup = Open-Archive $J.BACKUP_PATH $J.BACKUP_SHA256
    }
    $path = Join-Path $Files.Backup.Stage $Name
    if (& $Test $path) { return $path }
    throw "The old $Name was not found, not in the backup either. Nothing was started."
}

function Complete-Update {
    Remove-OldFile
    Clear-Journal
    Write-Info "Updated LibreChat from $($J.FROM_VERSION) to $($J.TARGET_VERSION)."
    Show-UpdateBackup
}

# The new version was started but is not ready. Its data is saved before the old data goes back.
function Undo-Update {
    Write-Info "LibreChat $($J.TARGET_VERSION) is not ready. Going back to $($J.FROM_VERSION)..."
    $backup = if (Test-Archive $J.BACKUP_PATH $J.BACKUP_SHA256) { Open-Archive $J.BACKUP_PATH $J.BACKUP_SHA256 -Unpack } else { $null }
    [void](Assert-Savable)
    if ($backup) { Assert-Restored $backup.Stage (Get-OverrideFile) }
    Assert-Space (InFolder 'backups') (Get-BackupMb)
    $Lc.Yes = $true
    Confirm-Extra
    Enter-Phase 'rollback_save'
    $copy = New-SafetyCopy "failed-update-$($J.TARGET_VERSION)"
    $J.SAFETY_BACKUP = $copy.Path
    $J.SAFETY_SHA256 = $copy.Sha
    if (-not $backup) { Complete-WithoutBackup; return }
    Remove-Writer
    Import-Archive $backup
    Start-Imported
}

# The backup from before the update is gone, so there is no way back to it. The installed files and
# the current data belong together and are saved: the update ends here, and every command works again.
function Complete-WithoutBackup {
    Remove-OldFile
    Clear-Journal
    Write-ErrLine "Cannot go back to LibreChat $($J.FROM_VERSION): the backup from before the update is missing or damaged: $($J.BACKUP_PATH)"
    Write-Info "LibreChat $($J.TARGET_VERSION) stays installed with all current data. It was not ready and is stopped now."
    Show-Safety
    Write-Info "$(Format-Run 'If you find the missing file, put it back. Then, to use it' (Format-RestoreLine $J.BACKUP_PATH $true $false))"
    $again = Format-Run 'To try the installed version with the current data again' (Format-CliLine 'start')
    $other = Find-OtherArchive
    if ($other) {
        Write-Info $again
        Write-Info "Another backup was checked and is complete: LibreChat $($other.Text). Newer chats are only in the safety copy."
        Write-Info (Format-Run 'To go back to it' (Format-RestoreLine $other.Path $true $false))
    } else {
        Write-Info "No other complete backup was found in $(InFolder 'backups')."
        Write-Info $again
    }
}

# The newest complete archive in the backup folder, but none of the version that did not become ready.
function Find-OtherArchive {
    foreach ($file in (Get-ChildItem -LiteralPath (InFolder 'backups') -Filter '*.zip' -File | Sort-Object LastWriteTimeUtc -Descending)) {
        $work = New-WorkFolder
        try {
            $found = Open-Archive $file.FullName -Folder $work
            if ($found.Pin.RELEASE_VERSION -eq $J.TARGET_VERSION) { continue }
            return [PSCustomObject]@{ Path = $file.FullName; Text = "$($found.Pin.RELEASE_VERSION), made $(Read-EnvValue (Join-Path $found.Stage 'manifest.env') 'CREATED_AT')" }
        } catch { Write-Verbose "$_" } finally { Remove-WorkFolder $work }
    }
}

# ---------------------------------------------------------------- commands

# Reads the options of one command. Every command knows --dir. A plain word is stored under ''.
function Read-Option {
    param([string]$Name, [string[]]$List, [string[]]$Flag = @(), [string[]]$Value = @(), [switch]$Word)
    $found = @{ '' = '' }
    foreach ($k in $Flag) { $found[$k] = $false }
    foreach ($k in $Value) { $found[$k] = '' }
    for ($i = 0; $i -lt $List.Count; $i++) {
        $k = $List[$i]
        if ($Flag -ccontains $k) { $found[$k] = $true }
        elseif ($Value -ccontains $k -or $k -ceq '--dir') {
            $i++
            if ($i -ge $List.Count) { throw "$k needs a value." }
            if ($k -ceq '--dir') { $Lc.Dir = $List[$i] } else { $found[$k] = $List[$i] }
        } elseif ($Word -and -not $k.StartsWith('-')) { $found[''] = $k }
        else { throw "Unknown option for ${Name}: $k" }
    }
    if ($found['--timeout']) {
        if ($found['--timeout'] -notmatch '^[0-9]{1,5}$') { throw '--timeout needs a number of seconds.' }
        $Lc.Timeout = [int]$found['--timeout']
    }
    if ($found['--yes']) { $Lc.Yes = $true }
    if ($Lc.Dir) { $Lc.Dir = Resolve-HostPath $Lc.Dir }
    return $found
}

function Show-ReadyGuide {
    param([string]$Url)
    $env_ = InFolder '.env'
    $line = { param($Name) "  $((Format-CliLine $Name).PadRight(22))  " }
    $where = if (Test-PowerShellOnly (Format-CliLine 'stop')) { ' in PowerShell' } else { '' }
    Write-Info @"

LibreChat is ready at $Url

Next steps:
1. Open $Url and create your account now. The first account is the admin.
2. Close the sign-up afterwards, so that nobody else can create an account:
   set ALLOW_REGISTRATION=false in $env_, then run${where}:
     $(Format-CliLine 'stop')
     $(Format-CliLine 'start')
3. Sign in and add an API key for your provider (OpenAI, Anthropic, Google, or others) in the
   model menu, or add keys to $env_ and run the same two commands.

Useful commands${where}:
$(& $line 'status')Show the version and the state of the services
$(& $line 'logs')Show recent logs (known secrets removed, check before sharing)
$(& $line 'backup')Save everything in one archive
$(& $line 'restore')Bring back an archive. $BackupWarning
$(& $line 'update')Update to a newer reviewed release
$(& $line 'stop')Stop LibreChat without deleting data
$(& $line 'doctor')Look for common problems
"@
}

function Start-LibreChat {
    param([bool]$Browser, [switch]$Guide)
    $version = (Assert-InstalledFile).RELEASE_VERSION
    Write-Info "Starting LibreChat $version..."
    if (-not (Start-AndCheck)) {
        Show-FailureHint
        Write-Info "Run $(Format-Inline 'doctor') to look for common problems."
        Exit-Command 1
    }
    $url = "http://localhost:$(Get-InstallPort)"
    if ($Browser -and $OnWindows -and -not ($env:CI -or $env:SSH_CONNECTION)) { try { Start-Process $url } catch { Write-Verbose "$_" } }
    if ($Guide) { Show-ReadyGuide $url } else { Write-Info "LibreChat $version is ready at $url" }
}

function Invoke-StartCommand {
    $option = Read-Option 'start' $args[0] @('--no-open') @('--timeout')
    Open-Install
    Resume-Work 'start'
    Start-LibreChat (-not $option['--no-open'])
}

function Invoke-StopCommand {
    [void](Read-Option 'stop' $args[0])
    Open-Install
    Write-Info 'Stopping LibreChat (all data is kept)...'
    Stop-Container $AppServices
    # "start" also starts the services of the override file, so they belong to this install.
    $known = Invoke-Docker (Get-ComposeArgument @('--profile', '*', 'config', '--services'))
    Stop-Container $(if ($known.ExitCode -eq 0) { $known.Lines } else { $AllServices })
    Remove-OwnJob
    $left = (Invoke-Docker @('ps', '--filter', "label=com.docker.compose.project=$($Lc.Project)", '--format', '{{.Names}}') -Must 'Could not ask Docker which services are running.').Lines
    Write-Info 'LibreChat is stopped.'
    if ($left) { Write-Info "Not touched, because no Compose file of this install starts them: $($left -join ' ')" }
    if ((Read-Journal) -eq 'ok' -and (Get-WorkName) -match $Unchanged) {
        # Nothing was changed, and the user wants everything stopped.
        Remove-OldFile
        Clear-Journal
    } else { Show-AnyJournal }
}

function Invoke-StatusCommand {
    [void](Read-Option 'status' $args[0])
    Assert-Install
    $port = Get-InstallPort
    Write-Info "Install dir: $($Lc.Dir)"
    if (Test-VersionCertain) { Write-Info "Installed:   $(Get-PinVersion) ($(Read-EnvValue (InFolder 'pin.env') 'RELEASE_COMMIT'))" }
    else { Write-Info 'Installed:   not certain, because work is unfinished (see below)' }
    Write-Info "URL:         http://localhost:$(if ($port) { $port } else { 'unknown' })"
    Assert-Docker
    $id = @(Get-ContainerId 'api')
    $image = if ($id) { (Invoke-Docker @('inspect', '--format', '{{.Config.Image}}', $id[0]) -Must 'Could not ask Docker about LibreChat.').Text.Trim() } else { '' }
    if (-not $image) { Write-Info 'Running:     nothing, LibreChat is stopped' }
    else {
        $running = $image -replace '^ghcr\.io/librechat-ai/librechat:([^@]*).*$', '$1'
        if ((Invoke-Http (Get-HealthUrl)) -ne 200) { $running = "not confirmed, a container of $running is up, but LibreChat does not answer" }
        elseif (-not $(try { Test-RunningImage } catch { Write-ErrLine "$($_.Exception.Message)"; $false })) { $running = "not confirmed, a container of $running answers, but it does not belong to the installed files" }
        Write-Info "Running:     $running"
        if ($image -ne (Read-EnvValue (InFolder 'pin.env') 'IMAGE_API')) { Write-Info "Warning:     the running LibreChat image is not the installed one: $image" }
    }
    Write-Info (Invoke-Docker @('ps', '-a', '--filter', "label=com.docker.compose.project=$($Lc.Project)", '--format', 'table {{.Names}}\t{{.Image}}\t{{.Status}}') -Must 'Could not ask Docker for the containers.').Text.TrimEnd()
    Show-AnyJournal
}

function Invoke-LogsCommand {
    $option = Read-Option 'logs' $args[0] @() @('--tail') -Word
    Assert-Install; Assert-Docker
    $list = @('logs', '--no-color', '--tail', $(if ($option['--tail']) { $option['--tail'] } else { '80' }))
    if ($option['']) { $list += $option[''] }
    $logs = Invoke-Docker (Get-ComposeArgument $list)
    Write-Info (Hide-Secret ($logs.Text + $logs.Err)).TrimEnd()
    if ($logs.ExitCode -ne 0) { Exit-Command 1 }
}

function Invoke-VersionCommand {
    [void](Read-Option 'version' $args[0])
    Assert-Install
    if (Test-VersionCertain) { Write-Info (Get-PinVersion); return }
    Write-ErrLine 'The installed version is not certain, because work is unfinished.'
    Show-AnyJournal
    Exit-Command 1
}

function Invoke-DoctorCommand {
    [void](Read-Option 'doctor' $args[0])
    $problems = New-Object System.Collections.Generic.List[string]
    $ok = { param($Text) Write-Info "[ok] $Text" }
    $warn = { param($Text) Write-Info "[warn] $Text" }
    $fail = { param($Text) Write-Info "[fail] $Text"; $problems.Add($Text) }
    Write-Info 'LibreChat doctor'
    Write-Info "PowerShell:  $($PSVersionTable.PSVersion)"
    Write-Info "Install dir: $($Lc.Dir)"
    if (Test-Administrator) { & $warn 'running as administrator: files that this command makes can belong to the administrators' }
    try { Assert-Docker; & $ok 'Docker and Docker Compose are ready' } catch { & $fail "$($_.Exception.Message)" }

    if ($Lc.Dir -and (Test-Path -LiteralPath $Lc.Dir)) {
        $problem = Get-FolderProblem $Lc.Dir -Mine
        if ($problem) { & $fail "$problem Run the installer again. In PowerShell, run:`n  $(Format-InstallerLine)" } else { & $ok 'owner and access list of the install folder let only you and the administrators write there' }
    }
    if ($Lc.Command) {
        $problem = Get-FolderProblem (Split-Path -Parent $Lc.Command)
        if ($problem) { & $fail "$problem This is the command folder." } else { & $ok "owner and access list of $(Split-Path -Parent $Lc.Command) let only you and the administrators write there (not checked: folders above it)" }
    }

    try {
        Assert-Install
        & $ok "managed install, Compose project $($Lc.Project)"
        try { Find-Origin } catch { & $fail "$($_.Exception.Message)" }
        if ($Lc.CopyOf) { & $fail "this folder is a copy of $($Lc.CopyOf) and must not be used" }
        elseif ($Lc.OldDirs) { & $warn 'this install was moved. The next start corrects the stored paths' }
        $work = New-WorkFolder ([System.IO.Path]::GetTempPath())
        if (-not (Test-File (InFolder 'docker-compose.yml')) -and (Test-File (InFolder 'docker-compose.yml.next'))) { throw 'unfinished work: the files are only partly replaced, see below' }
        $pin = Assert-InstalledFile (Join-Path $work 'pin.yml')
        & $ok "all files match the pin of LibreChat $($pin.RELEASE_VERSION)"
    } catch { & $fail "$($_.Exception.Message)" }

    if ($Lc.Dir -and (Test-File (InFolder '.env'))) {
        foreach ($k in @('CREDS_KEY', 'CREDS_IV', 'JWT_SECRET', 'JWT_REFRESH_SECRET', 'MEILI_MASTER_KEY', 'ADMIN_PANEL_SESSION_SECRET')) {
            if ((Read-EnvValue (InFolder '.env') $k).Length -ge 32) { & $ok "$k is set" } else { & $fail "$k is missing or too short" }
        }
        $port = Get-InstallPort
        if (-not $port) { & $fail 'PORT in .env is not a port number' }
        elseif ((Invoke-Http (Get-HealthUrl)) -eq 200) { & $ok "LibreChat answers on port $port" }
        else { & $warn "LibreChat does not answer on port $port" }
    }
    if ($Lc.Dir -and (Test-Path -LiteralPath $Lc.Dir)) {
        Write-Info "[info] free disk space: $(Get-FreeDiskMb $Lc.Dir) MB"
        $lock = ''
        try {
            $reader = New-Object System.IO.StreamReader([System.IO.File]::Open((InFolder '.librechat.lock'), 'Open', 'Read', 'ReadWrite'))
            try { $lock = $reader.ReadToEnd() } finally { $reader.Dispose() }
        } catch { Write-Verbose "$_" }
        foreach ($path in $(if (-not $Lc.CopyOf) { Get-Leftover $lock })) { & $warn "leftover of an interrupted command, or another command is running: $path (the next start, backup or update removes it)" }
        Show-AnyJournal
    }
    if ($problems.Count) {
        Write-Info "Doctor found $($problems.Count) problem(s)."
        Exit-Command 1
    }
    Write-Info 'Doctor found no problems.'
}

function Invoke-RepairCommand {
    $option = Read-Option 'repair' $args[0] @() @('--from')
    Open-Install
    $state = Read-Journal
    if ($state -eq 'unknown') { Show-UnknownJournal; Exit-Command 1 }
    if ($state -eq 'ok' -and (Get-WorkName) -match ':(switch|.*import)$') {
        $Lc.JournalLive = $true
        throw "An unfinished $($J.OP) has to be completed first. It puts the right files in place itself."
    }
    $backup = $null
    if ($option['--from']) {
        $from = Resolve-HostPath $option['--from']
        $backup = Open-Archive $from
        Assert-RepairSource $from $backup.Sha
    }
    Repair-InstalledFile $backup
    Write-Info "The files of LibreChat $(Get-PinVersion) are complete. No data was changed, nothing was started or stopped."
    Show-AnyJournal
}

function Invoke-BackupCommand {
    $option = Read-Option 'backup' $args[0] @('--yes') -Word
    Open-Install
    Resume-Work 'backup'
    $pin = Assert-Savable
    $path = if ($option['']) { Resolve-HostPath $option[''] } else { Join-Path (InFolder 'backups') "librechat-backup-$(Get-Timestamp).zip" }
    if (Test-Path -LiteralPath $path) { throw "The file already exists and was not replaced: $path" }
    Assert-Space (Split-Path -Parent $path) (Get-BackupMb)
    Confirm-Extra

    Reset-Journal
    $J.OP = 'backup'; $J.FROM_VERSION = $pin.RELEASE_VERSION; $J.BACKUP_PATH = $path
    $J.ORIG_RUNNING = $Lc.Running -join ' '; $J.YES = "$([int]$Lc.Yes)"
    Enter-Phase 'dump'
    Write-Info 'Pausing LibreChat for the backup...'
    Suspend-Writer
    [void](New-Archive $path)
    Undo-Work
    if ($Lc.Running -contains 'api' -and -not ((Test-RunningImage) -and (Wait-Ready))) {
        Write-Info "Warning: LibreChat was started again but does not answer yet. Check: $(Format-Inline 'status')"
    }
    Write-Info 'The archive holds your keys and all chats. Keep it private. The search index is not in it and is built again.'
}

function Invoke-RestoreCommand {
    $option = Read-Option 'restore' $args[0] @('--yes', '--allow-version-change', '--use-backup-override', '--without-safety-copy') @('--timeout') -Word
    if (-not $option['']) { throw "Usage: librechat restore <backup.zip> [--yes] [--allow-version-change] [--use-backup-override]. $BackupWarning" }
    $archive = Resolve-HostPath $option['']
    $override = $option['--use-backup-override']
    $Lc.WithoutSafety = $option['--without-safety-copy']
    Open-Install
    Resume-Work 'restore' $archive
    $live = $Lc.JournalLive
    if ($Lc.RestoreMode -eq 'start') {
        Write-Info 'This archive was already imported completely. Only starting and checking LibreChat now...'
        Start-Imported
        Write-Info 'To import the archive again and replace newer data, run the restore once more.'
        return
    }

    $backup = Open-Archive $archive -Unpack
    $version = $backup.Pin.RELEASE_VERSION
    Write-Info "Archive is complete (LibreChat $version)."
    $installed = Read-EnvValue (InFolder 'pin.env') 'RELEASE_VERSION'
    $installedPin = Get-PinId (InFolder 'pin.env')
    $fresh = -not ($Lc.RestoreMode -eq 'import' -and $backup.Sha -eq $J.BACKUP_SHA256)
    if (-not $fresh -and $J.BACKUP_OVERRIDE -eq '1') { $override = $true }

    $current = Get-OverrideFile
    $theirs = @('docker-compose.override.yml', 'docker-compose.override.yaml') | ForEach-Object { Join-Path $backup.Stage $_ } | Where-Object { Test-File $_ } | Select-Object -First 1
    if ($override) {
        Write-Info 'The override file of the backup will replace the installed one.'
        Assert-Restored $backup.Stage $theirs
    } else {
        Assert-Restored $backup.Stage $current
        if ($theirs -and (-not $current -or (Get-FileSha256 $theirs) -ne (Get-FileSha256 $current))) {
            Write-Info "The backup has another $(Split-Path -Leaf $theirs). It is not used. The installed one stays."
            Write-Info 'To use the one of the backup, add --use-backup-override.'
        }
    }

    # Everything that can refuse comes before the first change.
    $size = (Get-SizeMb $archive) * 3 + 64
    $empty = $false
    if ($Lc.RestoreMode -eq 'new') {
        if (Test-TargetData) { [void](Assert-Savable); $size += Get-BackupMb } else { $empty = $true }
    } else { Assert-Safety }
    Assert-Space $Lc.Dir $size

    if ($fresh) {
        Write-Info $BackupWarning
        $change = [bool]($installed -and $installed -ne $version)
        if ($change) { Write-Info "The backup is from LibreChat $version, installed is $installed." }
        $line = Format-Run 'To go on' (Format-RestoreLine $archive $change $override)
        if ($Lc.Yes) { if ($change -and -not $option['--allow-version-change']) { throw "Changing the version needs --allow-version-change. Nothing was changed. $line" } }
        elseif ([Console]::IsInputRedirected) { throw "A restore needs a confirmation. Nothing was changed. $line" }
        else {
            $expected = if ($change) { "RESTORE $version" } else { 'RESTORE' }
            if ((Read-Answer "This replaces all LibreChat data in $($Lc.Dir). Type `"$expected`" to continue") -cne $expected) {
                Write-Info 'Cancelled. Nothing was changed.'
                Exit-Command 1
            }
        }
    }
    Confirm-Extra
    Write-Info "Getting the images of LibreChat $version..."
    $stage = $backup.Stage
    $pull = Get-ComposeArgument @('pull', '--quiet', '--policy', 'missing') (Join-Path $stage '.env') (Join-Path $stage 'docker-compose.yml') (Join-Path $stage 'docker-compose.pin.yml') ''
    [void](Invoke-Docker $pull -Say -Must "Could not download the images of LibreChat $version. Nothing was changed.")

    $record = {
        $J.OP = 'restore'; $J.TARGET_VERSION = $version; $J.TARGET_PIN = Get-PinId (Join-Path $stage 'pin.env')
        $J.BACKUP_PATH = $archive; $J.BACKUP_SHA256 = $backup.Sha
        $J.YES = "$([int]$Lc.Yes)"; $J.BACKUP_OVERRIDE = "$([int][bool]$override)"; $J.TIMEOUT = "$($Lc.Timeout)"
    }
    if ($Lc.RestoreMode -eq 'import') {
        # The first safety copy and set of services stay recorded.
        if ($fresh) {
            if ($J.OP -eq 'update') { $J.FROM_VERSION = $J.TARGET_VERSION; $J.FROM_PIN = $J.TARGET_PIN }
            & $record
        }
        $J.BACKUP_PATH = $archive; $J.BACKUP_OVERRIDE = "$([int][bool]$override)"
    } else {
        $from = { $J.FROM_VERSION = $installed; $J.FROM_PIN = $installedPin; $J.EMPTY_TARGET = "$([int]$empty)" }
        if (-not $live) {
            Reset-Journal
            & $from
            $J.ORIG_RUNNING = $Lc.Running -join ' '
            & $record
            Enter-Phase 'save'
        }
        # With an earlier unfinished journal, that one stays until the new safety copy is complete.
        $J.CONFIG_COPY = ''
        $copy = [PSCustomObject]@{ Path = ''; Sha = '' }
        if ($empty) { Copy-Setting } else { $copy = New-SafetyCopy 'pre-restore'; Remove-Writer }
        & $from
        $J.SAFETY_BACKUP = $copy.Path; $J.SAFETY_SHA256 = $copy.Sha
        & $record
    }
    Import-Archive $backup
    Start-Imported
}

function Get-NewPin {
    param([string]$File, [string]$Path)
    if ($File) {
        if (-not (Test-File $File)) { throw "Pin file not found: $File. Nothing was changed." }
        Copy-File $File $Path
        return
    }
    $url = if ($env:LIBRECHAT_PIN_URL) { $env:LIBRECHAT_PIN_URL } else { $DefaultPinUrl }
    Write-Info "Looking for a reviewed release at $url..."
    if (-not (Get-Download $url $Path)) { throw 'The reviewed release is not available right now. Nothing was changed.' }
}

# same, newer, older, or files: the same version with other files.
function Compare-Pin {
    param([string]$Path)
    if ((Get-PinId $Path) -eq (Get-PinId (InFolder 'pin.env'))) { return 'same' }
    switch (Compare-SemVer (Read-Pin $Path).RELEASE_VERSION (Read-Pin (InFolder 'pin.env')).RELEASE_VERSION) { 0 { return 'files' } 1 { return 'newer' } default { return 'older' } }
}

function Invoke-UpdateCommand {
    $option = Read-Option 'update' $args[0] @('--check', '--yes', '--allow-downgrade') @('--pin-file', '--timeout')
    $pinFile = if ($option['--pin-file']) { Resolve-HostPath $option['--pin-file'] } else { '' }

    if ($option['--check']) {
        Assert-Install
        Show-AnyJournal
        $path = Join-Path (New-WorkFolder ([System.IO.Path]::GetTempPath())) 'pin.env'
        Get-NewPin $pinFile $path
        $new = (Read-Pin $path).RELEASE_VERSION
        $old = (Read-Pin (InFolder 'pin.env')).RELEASE_VERSION
        switch (Compare-Pin $path) {
            'same' { Write-Info "LibreChat is up to date ($old)." }
            'older' { Write-Info "The installed version $old is newer than the reviewed one ($new). No update available." }
            'files' { Write-Info "New files or images for $old are available." }
            'newer' { Write-Info "Update available: $old -> $new" }
        }
        return
    }

    Open-Install
    Resume-Work 'update'
    $old = (Assert-Savable).RELEASE_VERSION
    $path = Join-Path (New-WorkFolder) 'pin.env'
    Get-NewPin $pinFile $path
    $pin = Read-Pin $path
    $new = $pin.RELEASE_VERSION
    $order = Compare-Pin $path
    if ($order -eq 'same') { Write-Info "LibreChat is up to date ($old)."; return }
    if ($order -eq 'older' -and -not $option['--allow-downgrade']) {
        Write-Info "The installed version $old is newer than the reviewed one ($new). Nothing was changed."
        $more = @('--allow-downgrade')
        if ($pinFile) { $more += @('--pin-file', $pinFile) }
        Write-Info (Format-Run 'To go to the older version anyway' (Format-CliLine 'update' $more))
        Exit-Command 1
    }
    Assert-Docker $pin.MIN_COMPOSE_VERSION
    # Room for this backup and for a safety copy if the new version has to be taken back.
    Assert-Space (InFolder 'backups') ((Get-BackupMb) * 2)
    $newBase = Join-Path (Split-Path -Parent $path) 'docker-compose.yml'
    $newPin = Join-Path (Split-Path -Parent $path) 'docker-compose.pin.yml'
    Get-VerifiedFile $pin 'docker-compose.yml' $pin.COMPOSE_SHA256 $newBase
    Write-PinCompose $pin $newPin
    Assert-NextSetting $Lc.Dir @((InFolder '.env'), $newBase, $newPin, (Get-OverrideFile))
    Confirm-Extra

    # 1. Download while the old version keeps running.
    Reset-Journal
    $J.OP = 'update'; $J.FROM_VERSION = $old; $J.TARGET_VERSION = $new; $J.ORIG_RUNNING = $Lc.Running -join ' '
    $J.FROM_PIN = Get-PinId (InFolder 'pin.env'); $J.TARGET_PIN = Get-PinId $path; $J.YES = "$([int]$Lc.Yes)"; $J.TIMEOUT = "$($Lc.Timeout)"
    Enter-Phase 'pull'
    $nextBase = InFolder 'docker-compose.yml.next'
    $nextPin = InFolder 'docker-compose.pin.yml.next'
    Copy-File $newBase $nextBase
    Write-PinCompose $pin $nextPin
    Copy-File $path (InFolder 'pin.env.next')
    Assert-Image $pin (InFolder '.env') $nextBase $nextPin
    Write-Info "Downloading the images of $new while $old keeps running..."
    Get-Image $nextBase $nextPin "Could not download the images of $new."

    # 2. Back up. The writers stay stopped until the new version starts.
    Enter-Phase 'backup'
    Write-Info 'Pausing LibreChat for the backup before the update...'
    Suspend-Writer
    $archive = Join-Path (InFolder 'backups') "pre-update-$old-to-$new-$(Get-Timestamp).zip"
    $sum = New-Archive $archive
    $J.BACKUP_PATH = $archive
    $J.BACKUP_SHA256 = $sum

    # 3. Switch the files. The old ones stay until the update is finished.
    Copy-File (InFolder 'pin.env') (InFolder 'pin.previous.env')
    Enter-Phase 'switch'
    Move-Over (InFolder 'docker-compose.yml') (InFolder 'docker-compose.previous.yml')
    Move-Over $nextPin (InFolder 'docker-compose.pin.yml')
    Move-Over (InFolder 'pin.env.next') (InFolder 'pin.env')

    # 4. Start. From here on the new version can write data.
    Enter-Phase 'start'
    Write-Info "Starting LibreChat $new..."
    if (Start-AndCheck $J.TARGET_PIN) { Complete-Update; return }
    Show-FailureHint
    Undo-Update
    Exit-Command 1
}

function Get-Image {
    param([string]$Base, [string]$PinFile, [string]$Must)
    $list = Get-ComposeArgument @('pull') (InFolder '.env') $Base $PinFile ''
    if ((Invoke-Docker $list -Show).ExitCode -eq 0) { return }
    Write-Info 'The download failed. Trying once more...'
    Start-Sleep -Seconds 2
    [void](Invoke-Docker $list -Show -Must $Must)
}

# ---------------------------------------------------------------- installer

function Test-Administrator {
    if (-not $OnWindows) { return ((& id -u) -eq '0') }
    $me = New-Object System.Security.Principal.WindowsPrincipal([System.Security.Principal.WindowsIdentity]::GetCurrent())
    return $me.IsInRole([System.Security.Principal.WindowsBuiltInRole]::Administrator)
}

function Assert-PortFree {
    param([string]$Port, [string]$Name)
    $busy = "$env:LIBRECHAT_BUSY_PORTS".Split(',') -contains $Port
    if (-not $busy) {
        try {
            $listener = New-Object System.Net.Sockets.TcpListener([System.Net.IPAddress]::Loopback, [int]$Port)
            $listener.Start()
            $listener.Stop()
        } catch { $busy = $true }
    }
    if ($busy) { throw "Port $Port is already in use. Choose another one with $Name <port>." }
}

function Write-OverrideIfMissing {
    if (Get-OverrideFile) { return }
    Write-File (InFolder 'docker-compose.override.yml') @"
# Your own LibreChat settings. The installer and 'librechat update' never overwrite this file.
# Example: mount librechat.yaml after creating it in this folder:
# services:
#   api:
#     volumes:
#       - type: bind
#         source: ./librechat.yaml
#         target: /app/librechat.yaml
services: {}

"@
}

# Compose uses fixed container names, so only one LibreChat can exist on a computer.
function Assert-ContainerName {
    param([hashtable]$Pin)
    foreach ($line in (Invoke-Docker @('ps', '-a', '--format', '{{.Names}} {{.Label "com.docker.compose.project"}}') -Must 'Could not ask Docker for its containers.').Lines) {
        $name, $project = $line -split ' ', 2
        if (($Pin.CONTAINER_NAMES -split ' ') -ccontains $name -and $project -ne $Lc.Project) {
            throw "A container with the name $name already exists (Compose project: $(if ($project) { $project } else { 'none' })). LibreChat uses fixed container names, so remove that install first."
        }
    }
}

# Returns true when the folder holds an install made by this installer.
function Test-ManagedFolder {
    if (-not (Test-Path -LiteralPath $Lc.Dir)) { return $false }
    if (-not (Test-Path -LiteralPath $Lc.Dir -PathType Container)) { throw "This is not a folder: $($Lc.Dir)" }
    $problem = Get-FolderProblem $Lc.Dir -Mine
    if ($problem -match 'belongs to another user') { throw "$problem Choose another folder with -Dir." }
    $marker = InFolder '.librechat-managed'
    if ((Test-File $marker) -and -not (Get-FolderProblem $marker -Mine)) { return $true }
    if (Get-ChildItem -LiteralPath $Lc.Dir -Force | Where-Object { $_.Name -ne '.librechat.lock' -and $_.Name -notlike '.librechat-work.*' }) {
        throw "$($Lc.Dir) is not empty and was not made by this installer. Nothing was changed. Choose an empty folder with -Dir."
    }
    if ($problem) { throw "$problem Choose another folder with -Dir, best one that does not exist yet." }
    return $false
}

function Install-Command {
    param([string]$Text)
    $folder = Split-Path -Parent $Lc.Command
    if (-not (Test-Path -LiteralPath $folder)) {
        New-Folder $folder
        if ($OnWindows) { Set-PrivateAccess $folder }
    }
    $quoted = "'" + [System.Management.Automation.Language.CodeGeneration]::EscapeSingleQuotedStringContent($Lc.Dir) + "'"
    $source = [regex]::Replace($Text, '(?m)^\$DefaultInstallDir = .*$', { "`$DefaultInstallDir = $quoted" })
    # The byte order mark makes Windows PowerShell read names with accents correctly.
    Write-File (Join-Path $folder $CommandFile) -Bytes ([byte[]](0xEF, 0xBB, 0xBF) + $Utf8.GetBytes($source + "`n"))
    # Full paths, and no look into the current folder. The module path of a newer PowerShell must not be inherited.
    Write-File $Lc.Command ((@(
                '@echo off'
                'rem LibreChat local stack installer and CLI'
                'setlocal'
                'set "NoDefaultCurrentDirectoryInExePath=1"'
                'set "PSModulePath="'
                "`"%SystemRoot%\System32\WindowsPowerShell\v1.0\powershell.exe`" -NoProfile -ExecutionPolicy Bypass -File `"%~dp0$CommandFile`" %*"
                'exit /b %errorlevel%'
            ) -join "`r`n") + "`r`n")
    $script:DefaultInstallDir = $Lc.Dir
    Write-Info "Installed the command: $($Lc.Command)"
    if (-not $OnWindows) { return }
    $path = "$([Environment]::GetEnvironmentVariable('Path', 'User'))"
    if ($path.Split(';') -notcontains $folder) {
        [Environment]::SetEnvironmentVariable('Path', "$path;$folder".TrimStart(';'), 'User')
        Write-Info "Added $folder to your PATH. Open a new terminal to run 'librechat' directly."
    }
    if ($env:PATH.Split(';') -notcontains $folder) { $env:PATH = "$env:PATH;$folder" }
}

function Invoke-InstallCommand {
    $Lc.Dir = if ($env:LIBRECHAT_DIR) { $env:LIBRECHAT_DIR } elseif ($env:LOCALAPPDATA) { Join-Path $env:LOCALAPPDATA 'LibreChat' } else { '' }
    $option = Read-Option 'install' $args[0] @('--non-interactive', '--no-open') @('--bin-dir', '--port', '--admin-port', '--pin-file', '--timeout')
    if (-not $Lc.Dir) { throw 'LOCALAPPDATA is not set. Use -Dir <path>.' }
    $port = $option['--port']; $adminPort = $option['--admin-port']
    foreach ($value in @($port, $adminPort)) { if ($value -and -not (Test-Port $value)) { throw "This is not a port number: $value" } }
    $browser = -not ($option['--non-interactive'] -or $option['--no-open'] -or [Console]::IsInputRedirected)
    if (Test-Administrator) {
        Write-Info 'Warning: you run this as administrator. LibreChat does not need it. A normal PowerShell window is safer.'
    }

    $bin = if ($option['--bin-dir']) { $option['--bin-dir'] } elseif ($env:LIBRECHAT_BIN_DIR) { $env:LIBRECHAT_BIN_DIR } else { InFolder 'bin' }
    $bin = Resolve-HostPath $bin
    $temp = New-WorkFolder ([System.IO.Path]::GetTempPath())
    $newPin = Join-Path $temp 'pin.env'
    $pinFile = if ($option['--pin-file']) { $option['--pin-file'] } else { $env:LIBRECHAT_PIN_FILE }
    if ($pinFile) { Get-NewPin (Resolve-HostPath $pinFile) $newPin } else { Write-File $newPin "$DefaultPinEnv`n" }
    $pin = Read-Pin $newPin
    Assert-Docker $pin.MIN_COMPOSE_VERSION
    if (Test-Path -LiteralPath $bin) {
        $problem = Get-FolderProblem $bin
        if ($problem) { throw "$problem This is the command folder. Choose another one with -BinDir." }
    }
    $Lc.Command = Join-Path $bin 'librechat.cmd'
    foreach ($file in @($Lc.Command, (Join-Path $bin $CommandFile))) {
        if ((Test-Path -LiteralPath $file) -and -not ((Test-File $file) -and [System.IO.File]::ReadAllText($file).Contains($OwnMark))) {
            throw "$file exists and is another program. Nothing was changed. Choose another folder with -BinDir."
        }
    }

    $managed = Test-ManagedFolder
    if ($managed) {
        Set-PrivateAccess $Lc.Dir
        Lock-Install
        Assert-Install
        Assert-Place
        # An installer that was killed before it wrote .env left nothing to keep.
        if (-not (Test-File (InFolder '.env')) -and -not (Test-Path -LiteralPath (InFolder '.librechat-journal')) -and -not (Test-TargetData)) { $managed = $false }
    }

    if (-not $managed) {
        if (-not $port) { $port = if ($env:LIBRECHAT_PORT) { $env:LIBRECHAT_PORT } else { '3080' } }
        if (-not $adminPort) { $adminPort = if ($env:LIBRECHAT_ADMIN_PORT) { $env:LIBRECHAT_ADMIN_PORT } else { '3000' } }
        if (-not (Test-Port $port) -or -not (Test-Port $adminPort)) { throw "This is not a port number: $port or $adminPort" }
        if ($port -eq $adminPort) { throw 'LibreChat and the admin panel need two different ports.' }
        Assert-ContainerName $pin
        Assert-Space $Lc.Dir 0 $(if ($env:LIBRECHAT_MIN_DISK_MB) { $env:LIBRECHAT_MIN_DISK_MB } else { '6144' })
        Assert-PortFree $port '-Port'
        Assert-PortFree $adminPort '-AdminPort'
        Write-Info "Installing LibreChat $($pin.RELEASE_VERSION) into $($Lc.Dir)..."
        $base = Join-Path $temp 'docker-compose.yml'
        $example = Join-Path $temp 'env.example'
        Get-VerifiedFile $pin 'docker-compose.yml' $pin.COMPOSE_SHA256 $base
        Get-VerifiedFile $pin '.env.example' $pin.ENV_EXAMPLE_SHA256 $example

        New-Folder $Lc.Dir
        Set-PrivateAccess $Lc.Dir
        if (-not $Lc.Lock) {
            Lock-Install
            if (Test-ManagedFolder) { throw "Another installer worked in $($Lc.Dir) at the same time. Run the installer again." }
            Remove-OldWork
        }
        if (-not $Lc.Project) { $Lc.Project = "librechat-$(Get-RandomHex 4)" }
        if ((Invoke-Docker @('volume', 'ls', '-q', '--filter', "name=$($Lc.Project)_") -Must 'Could not ask Docker for its volumes.').Lines) {
            throw "Docker volumes named $($Lc.Project)_* already exist. Nothing was changed. Run the installer again."
        }
        Write-Marker
        New-DataFolder
        Copy-File $newPin (InFolder 'pin.env')
        Copy-File $base (InFolder 'docker-compose.yml')
        # LibreChat saves scheduled chats only when it knows that no other process uses its database.
        # An override file that is already there can name another database.
        if (-not (Get-OverrideFile)) { [System.IO.File]::AppendAllText($example, "`n# Only right while one LibreChat process uses this database.`nSCHEDULES_SINGLE_PROCESS=true`n") }
        Write-OverrideIfMissing
        $separator = [System.IO.Path]::PathSeparator
        Set-EnvValue $example (InFolder '.env') ([ordered]@{
                COMPOSE_PROJECT_NAME = $Lc.Project
                COMPOSE_FILE = @('docker-compose.yml', 'docker-compose.pin.yml', (Split-Path -Leaf (Get-OverrideFile))) -join $separator
                PORT = $port; ADMIN_PANEL_PORT = $adminPort
                DOMAIN_CLIENT = "http://localhost:$port"; DOMAIN_SERVER = "http://localhost:$port"
                UID = '1000'; GID = '1000'
                CREDS_KEY = Get-RandomHex 32; CREDS_IV = Get-RandomHex 16
                JWT_SECRET = Get-RandomHex 32; JWT_REFRESH_SECRET = Get-RandomHex 32
                MEILI_MASTER_KEY = Get-RandomHex 32; ADMIN_PANEL_SESSION_SECRET = Get-RandomHex 32
            })
    }

    # First of all, so that unfinished work is read by the newest command.
    Install-Command $script:CliSource

    if ($managed) {
        Write-Info "Found an existing install in $($Lc.Dir). Checking its files, your data and keys stay..."
        Resume-Work 'install'
        Repair-InstalledFile
        $env_ = InFolder '.env'
        $have = Get-InstallPort
        if ($port -and $port -ne $have) {
            throw "This install uses port $have. To change it, edit PORT, DOMAIN_CLIENT and DOMAIN_SERVER in $env_, then run $(Format-Inline 'stop') and $(Format-Inline 'start')."
        }
        $have = Read-EnvValue $env_ 'ADMIN_PANEL_PORT'
        if ($adminPort -and $adminPort -ne $have) { throw "This install uses admin port $have. To change it, edit ADMIN_PANEL_PORT in $env_, then run $(Format-Inline 'start')." }
        New-DataFolder
        Write-OverrideIfMissing
    } else {
        [void](Assert-InstalledFile)
        Write-Info "Downloading the images of LibreChat $($pin.RELEASE_VERSION)..."
        Get-Image (InFolder 'docker-compose.yml') (InFolder 'docker-compose.pin.yml') 'Could not download the images. Run the installer again when the network is available.'
    }
    Start-LibreChat $browser -Guide
}

# ---------------------------------------------------------------- main

function Show-Usage {
    Write-Info @"
Usage: librechat <command> [options]

Commands:
  start      Start LibreChat and wait until it is ready
  stop       Stop LibreChat and the services of your override file (all data is kept)
  update     Back up, update to the newest reviewed release, go back if it does not start
             --check only looks, --yes, --allow-downgrade, --pin-file <file>
  status     Show the version, the address and the services
  logs       Show recent logs (known secrets removed, check before sharing)
             --tail <lines>, or the name of a service
  doctor     Look for common problems
  repair     Put back missing or changed installation files. Changes no data
             --from <backup.zip> for a missing .env or pin.env
  backup     Save everything in one archive: backup [file] [--yes]
  restore    Bring back an archive: restore <backup.zip>
             $BackupWarning
             --yes, --allow-version-change
             --use-backup-override  also use the override file of the backup
  version    Show the installed version, or say which work is unfinished
  help       Show this help

All commands accept --dir <path> for another install folder.
"@
}

function Invoke-Main {
    $name = if ($Argv.Count) { "$($Argv[0])" } else { 'help' }
    [string[]]$rest = @($Argv | Select-Object -Skip 1)
    # Stays when Ctrl+C ends the command.
    $Lc.ExitCode = 130
    try {
        Add-Type -AssemblyName System.IO.Compression, System.IO.Compression.FileSystem
        foreach ($text in $rest) { if ($text -match '[\r\n]') { throw 'A path with a line break cannot be used. Nothing was changed.' } }
        if ($DefaultInstallDir -ne '__LIBRECHAT_DEFAULT_DIR__') { $Lc.Dir = $DefaultInstallDir }
        if ($env:LIBRECHAT_DIR) { $Lc.Dir = $env:LIBRECHAT_DIR }
        if ($name -cin @('start', 'stop', 'update', 'status', 'logs', 'doctor', 'repair', 'backup', 'restore', 'version')) { & "Invoke-${name}Command" $rest }
        elseif ($name -ceq '__install') { Invoke-InstallCommand $rest }
        elseif ($name -in @('help', '--help', '-h')) { Show-Usage }
        else { throw "Unknown command: $name. Run: librechat help" }
        $Lc.ExitCode = 0
    } catch {
        if ($_.Exception.Message -ne $Halt) {
            Write-ErrLine "$($_.Exception.Message)"
            $Lc.ExitCode = 1
        }
    } finally { Complete-Command }
}

$installedFile = "$PSCommandPath" -and (Split-Path -Leaf $PSCommandPath) -eq $CommandFile
if ($installedFile) { $Lc.Command = Join-Path (Split-Path -Parent $PSCommandPath) 'librechat.cmd' }
Invoke-Main
if ($installedFile) { exit $Lc.ExitCode }
$global:LASTEXITCODE = $Lc.ExitCode
'@
# END CLI SOURCE

function Invoke-LibreChatEntry {
    param([string]$Dir = '', [string]$BinDir = '', [int]$Port = 0, [int]$AdminPort = 0, [string]$PinFile = '', [int]$Timeout = 180,
        [switch]$NonInteractive, [switch]$Yes, [switch]$NoOpen, [switch]$Help)
    if ($Help) {
        [Console]::Out.WriteLine('Usage: install.ps1 [-Dir <path>] [-BinDir <path>] [-Port <port>] [-AdminPort <port>] [-PinFile <file>] [-Timeout <seconds>] [-NonInteractive] [-NoOpen]')
        [Console]::Out.WriteLine('Running it again renews the librechat command, repairs missing files and keeps your data.')
        return
    }
    $list = @('__install', '--timeout', "$Timeout")
    if ($Dir) { $list += @('--dir', $Dir) }
    if ($BinDir) { $list += @('--bin-dir', $BinDir) }
    if ($Port) { $list += @('--port', "$Port") }
    if ($AdminPort) { $list += @('--admin-port', "$AdminPort") }
    if ($PinFile) { $list += @('--pin-file', $PinFile) }
    if ($NonInteractive -or $Yes) { $list += '--non-interactive' }
    if ($NoOpen) { $list += '--no-open' }
    # Runs from memory, because Windows does not run script files by default.
    & ([scriptblock]::Create($script:CliSource)) @list
    if ($global:LASTEXITCODE -eq 0) { return }
    # "exit" would close the window of a user who pasted the command.
    if ($PSCommandPath) { exit $global:LASTEXITCODE }
    throw 'The installation did not finish. The reason is above.'
}

Invoke-LibreChatEntry @PSBoundParameters
