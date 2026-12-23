#requires -RunAsAdministrator
param(
    [string]$Project,
    [string]$Address,
    [string]$CodexPath,
    [string]$RelayName,
    [string]$RelayTarget,
    [ValidateRange(1024, 65535)][int]$RelayPort = 4325
)

$ErrorActionPreference = 'Stop'
$identity = [Security.Principal.WindowsIdentity]::GetCurrent()
$state = Join-Path $env:LOCALAPPDATA 'CodexRemote'
$settingsFile = Join-Path $state 'installed.json'
$previous = if (Test-Path -LiteralPath $settingsFile) {
    Get-Content -Raw -LiteralPath $settingsFile | ConvertFrom-Json
}
if (-not $Project) {
    $Project = if ($previous) { $previous.project } else { $env:USERPROFILE }
}
$projectPath = (Resolve-Path -LiteralPath $Project).Path
if (-not (Test-Path -LiteralPath $projectPath -PathType Container)) { throw 'Le projet doit etre un dossier.' }

function Install-Dependency([string]$Id) {
    $winget = (Get-Command winget.exe -ErrorAction Stop).Source
    & $winget install --id $Id --exact --source winget --silent --accept-package-agreements --accept-source-agreements
    if ($LASTEXITCODE) { throw "Echec de l'installation de $Id ($LASTEXITCODE)." }
}

function Test-NodeRuntime([string]$Path) {
    if (-not $Path -or -not (Test-Path -LiteralPath $Path -PathType Leaf)) { return $false }
    $version = & $Path --version
    return ($LASTEXITCODE -eq 0 -and $version -match '^v(\d+)\.' -and [int]$Matches[1] -ge 22)
}

$node = (Get-Command node.exe -ErrorAction SilentlyContinue).Source
if (-not (Test-NodeRuntime $node)) {
    $node = Join-Path $env:ProgramFiles 'nodejs\node.exe'
    if (-not (Test-NodeRuntime $node)) {
        Install-Dependency 'OpenJS.NodeJS.LTS'
    }
}
if (-not (Test-NodeRuntime $node)) {
    throw 'Node.js 22 ou plus recent est requis.'
}
$env:Path = "$(Split-Path -Parent $node);$env:Path"

if (-not $CodexPath -and $previous -and (Test-Path -LiteralPath $previous.codex -PathType Leaf)) {
    $CodexPath = $previous.codex
}
if (-not $CodexPath) { $CodexPath = (Get-Command codex.exe -ErrorAction SilentlyContinue).Source }
if (-not $CodexPath) {
    foreach ($package in (Get-AppxPackage -Name 'OpenAI.Codex' | Sort-Object Version -Descending)) {
        $candidate = Join-Path $package.InstallLocation 'app\resources\codex.exe'
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $CodexPath = $candidate; break }
    }
}
if (-not $CodexPath) {
    $prefix = Join-Path $state 'tools'
    foreach ($directory in @($prefix, (Join-Path $env:APPDATA 'npm'), (Split-Path -Parent $node))) {
        $candidate = Join-Path $directory 'node_modules\@openai\codex\bin\codex.js'
        if (Test-Path -LiteralPath $candidate -PathType Leaf) { $CodexPath = $candidate; break }
    }
    if (-not $CodexPath) {
        $npm = Join-Path (Split-Path -Parent $node) 'node_modules\npm\bin\npm-cli.js'
        if (-not (Test-Path -LiteralPath $npm -PathType Leaf)) { throw 'npm manquant. Installe Node.js avec npm.' }
        & $node $npm install --global --prefix $prefix '@openai/codex'
        if ($LASTEXITCODE) { throw "Installation de Codex CLI en echec ($LASTEXITCODE)." }
        $CodexPath = Join-Path $prefix 'node_modules\@openai\codex\bin\codex.js'
        Write-Host "Pour connecter Codex sur ce PC, lance : & '$node' '$CodexPath' login"
    }
}
$CodexPath = (Resolve-Path -LiteralPath $CodexPath).Path
switch ([IO.Path]::GetExtension($CodexPath)) {
    '.exe' { & $CodexPath --version }
    '.js' { & $node $CodexPath --version }
    default { throw 'Indique codex.exe ou le point d entree codex.js avec -CodexPath.' }
}
if ($LASTEXITCODE) { throw 'Codex CLI ne demarre pas.' }

$wingetFfmpeg = Join-Path $env:LOCALAPPDATA 'Microsoft\WinGet\Links\ffmpeg.exe'
if (-not (Get-Command ffmpeg.exe -ErrorAction SilentlyContinue)) {
    $env:Path += ';' + [Environment]::GetEnvironmentVariable('Path', 'User') +
        ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine')
}
if (-not (Get-Command ffmpeg.exe -ErrorAction SilentlyContinue) -and
    -not (Test-Path -LiteralPath $wingetFfmpeg -PathType Leaf)) {
    try { Install-Dependency 'Gyan.FFmpeg' }
    catch { Write-Warning 'FFmpeg indisponible. Le direct utilisera MJPEG.' }
}

$bootTask = "CodexRemote-Boot-$($identity.User.Value)"
$desktopTask = "CodexRemote-Desktop-$($identity.User.Value)"

$releaseId = [guid]::NewGuid().ToString('N')
$release = Join-Path (Join-Path $state 'releases') $releaseId
New-Item -ItemType Directory -Path $release -Force | Out-Null
foreach ($name in @('run.ps1', 'enable-lan.ps1', 'server.mjs', 'codex.mjs', 'catalog.mjs', 'sessions.mjs',
                    'media.mjs', 'screen.mjs', 'screen-video.mjs', 'relay.mjs', 'codex-close.mjs',
                    'capture-screen.ps1', 'screen-input.ps1', 'close-codex.ps1', 'voice.mjs', 'setup-voice.ps1', 'public')) {
    $source = Join-Path $PSScriptRoot $name
    Copy-Item -LiteralPath $source -Destination $release -Recurse
    if ($name.EndsWith('.ps1')) { Unblock-File -LiteralPath (Join-Path $release $name) }
}
try { & (Join-Path $release 'setup-voice.ps1') -StateDirectory $state }
catch { Write-Warning 'Modèle vocal indisponible. Relance setup-voice.ps1 pour activer les vocaux.' }

$lanFile = Join-Path $state 'lan.json'
$lan = if (Test-Path -LiteralPath $lanFile) { Get-Content -Raw -LiteralPath $lanFile | ConvertFrom-Json }
$relayFile = Join-Path $state 'relays.json'
$previousRelays = if (Test-Path -LiteralPath $relayFile) { [IO.File]::ReadAllText($relayFile) }
$relayUpdate = $null
if ($RelayName -or $RelayTarget) {
    $RelayName = ([string]$RelayName).Trim()
    $target = $null
    if (!$RelayName -or $RelayName.Length -gt 80 -or
        ![uri]::TryCreate($RelayTarget, [UriKind]::Absolute, [ref]$target) -or
        $target.Scheme -ne 'https' -or $target.Host -notlike '*.ts.net' -or $target.AbsolutePath -ne '/' -or
        $target.UserInfo -or $target.Query -or $target.Fragment) {
        throw 'Indique -RelayName et une adresse HTTPS Tailscale Serve avec -RelayTarget.'
    }
    $reserved = @(4317, 4318)
    if ($lan) { $reserved += @($lan.httpsPort, $lan.certificatePort) }
    else { $reserved += @(4319, 4320) }
    if ($RelayPort -in $reserved) { throw 'Ce port est deja reserve a CodexRemote. Choisis un autre -RelayPort.' }
    $entries = @()
    if ($previousRelays) { $entries = @(ConvertFrom-Json -InputObject $previousRelays) }
    $entries = @($entries | Where-Object { $_.name -ne $RelayName })
    if ($entries.Count -ge 12 -or $entries.port -contains $RelayPort) {
        throw 'Limite de relais atteinte ou port deja utilise par un autre relais. Choisis un autre -RelayPort.'
    }
    $entries += @{ name = $RelayName; target = $target.AbsoluteUri; port = $RelayPort }
    $relayUpdate = ConvertTo-Json -InputObject $entries -Depth 3
}
if (-not $Address -and $lan) {
    $existingNetwork = Get-NetIPAddress -AddressFamily IPv4 -IPAddress $lan.address -ErrorAction SilentlyContinue |
        Select-Object -First 1
    if ($existingNetwork -and $existingNetwork.PrefixLength -gt 0 -and $existingNetwork.PrefixLength -lt 32) {
        $Address = $lan.address
    }
}
$enableLan = Join-Path $release 'enable-lan.ps1'
$httpsOptions = @{ StateDirectory = $state }
if ($Address) { $httpsOptions.Address = $Address }
if ($lan) {
    $httpsOptions.HttpsPort = $lan.httpsPort
    $httpsOptions.CertificatePort = $lan.certificatePort
}
& $enableLan @httpsOptions

foreach ($name in @('run-installed.ps1', 'codex-remote.cmd', 'tailscale.cmd', 'tailscale.ps1')) {
    $destination = Join-Path $state $name
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot $name) -Destination $destination -Force
    Unblock-File -LiteralPath $destination
}

$taskOptions = @{
    AllowStartIfOnBatteries = $true; DontStopIfGoingOnBatteries = $true; StartWhenAvailable = $true
    MultipleInstances = 'IgnoreNew'; RestartCount = 10; RestartInterval = (New-TimeSpan -Minutes 1)
    ExecutionTimeLimit = (New-TimeSpan -Minutes 3)
}
$options = New-ScheduledTaskSettingsSet @taskOptions
$launch = Join-Path $state 'run-installed.ps1'
$powershell = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
$arguments = '-NoLogo -NoProfile -NonInteractive -WindowStyle Hidden -ExecutionPolicy RemoteSigned -File "{0}"' -f $launch
$action = New-ScheduledTaskAction -Execute $powershell -Argument "$arguments StartInteractive" -WorkingDirectory $state
$desktopRegistration = @{
    TaskName = $desktopTask; Action = $action; Trigger = (New-ScheduledTaskTrigger -AtLogOn -User $identity.Name)
    Settings = $options; Principal = (New-ScheduledTaskPrincipal -UserId $identity.Name -LogonType Interactive -RunLevel Limited)
    Force = $true
}
Register-ScheduledTask @desktopRegistration | Out-Null

$pending = Join-Path $state "$releaseId.pending.json"
@{ deployment = $releaseId; project = $projectPath; node = $node; codex = $CodexPath } |
    ConvertTo-Json | Set-Content -LiteralPath $pending -Encoding UTF8
$backup = Join-Path $state 'installed.previous.json'
if ($previous) { [IO.File]::Replace($pending, $settingsFile, $backup) }
else { [IO.File]::Move($pending, $settingsFile) }

try {
    if ($relayUpdate) { [IO.File]::WriteAllText($relayFile, $relayUpdate) }
    & $enableLan -StateDirectory $state -Firewall
    Start-ScheduledTask -TaskName $desktopTask
    $record = Join-Path $state 'bridge.json'
    $deadline = [DateTime]::UtcNow.AddSeconds(45)
    do {
        Start-Sleep -Milliseconds 400
        $bridge = if (Test-Path -LiteralPath $record) {
            try { Get-Content -Raw -LiteralPath $record | ConvertFrom-Json } catch { }
        }
    } until ($bridge.deployment -eq $releaseId -or [DateTime]::UtcNow -ge $deadline)
    if ($bridge.deployment -ne $releaseId) { throw "La passerelle n'a pas demarre. Consulte $state\autostart.errors.log et bridge.errors.log." }
} catch {
    if ($relayUpdate) {
        if ($previousRelays) { [IO.File]::WriteAllText($relayFile, $previousRelays) }
        elseif (Test-Path -LiteralPath $relayFile) { Remove-Item -LiteralPath $relayFile }
        & $enableLan -StateDirectory $state -Firewall
    }
    if ($previous) {
        [IO.File]::Replace($backup, $settingsFile, (Join-Path $state "$releaseId.failed.json"))
        Start-ScheduledTask -TaskName $desktopTask
    }
    throw
}
if (Get-ScheduledTask -TaskName $bootTask -ErrorAction SilentlyContinue) {
    Unregister-ScheduledTask -TaskName $bootTask -Confirm:$false
}
Write-Host 'Demarrage automatique configure a l ouverture de session Windows.'
if ($relayUpdate) {
    $lan = Get-Content -Raw -LiteralPath $lanFile | ConvertFrom-Json
    Write-Host ('Relais {0} : https://{1}:{2}/' -f $RelayName, $lan.address, $RelayPort)
}
Write-Host ('Code de jumelage : & "{0}" Pair' -f (Join-Path $state 'codex-remote.cmd'))
