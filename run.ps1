param(
    [ValidateSet('Start', 'StartInteractive', 'Restart', 'Status', 'Pair', 'Stop')]
    [string]$Action = 'Start',
    [string]$Project = (Split-Path -Parent $PSScriptRoot),
    [string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'CodexRemote'),
    [ValidateRange(1, 65535)]
    [int]$Port = 4317,
    [ValidateRange(1, 65535)]
    [int]$CodexPort = 4318,
    [string]$NodePath,
    [string]$CodexPath,
    [string]$Deployment,
    [switch]$RequireLan
)

$ErrorActionPreference = 'Stop'
$localUrl = "http://127.0.0.1:$Port"
$codexUrl = "ws://127.0.0.1:$CodexPort"
$stateRoot = [IO.Path]::GetFullPath($StateDirectory)
$bridgeLog = Join-Path $stateRoot 'bridge.log'

function Find-Executable([string]$Name, [string]$Package, [string]$RelativePath) {
    $command = Get-Command "$Name.exe" -ErrorAction SilentlyContinue
    if ($command) { return $command.Source }
    foreach ($installed in (Get-AppxPackage -Name $Package | Sort-Object Version -Descending)) {
        $path = Join-Path $installed.InstallLocation $RelativePath
        if (Test-Path -LiteralPath $path) { return $path }
    }
    throw "$Name introuvable sur ce PC."
}

function Managed-Process([string]$Name) {
    $record = Join-Path $stateRoot "$Name.json"
    if (-not (Test-Path -LiteralPath $record)) { return }
    $saved = Get-Content -Raw -LiteralPath $record | ConvertFrom-Json
    $process = Get-Process -Id $saved.pid -ErrorAction SilentlyContinue
    if ($process -and $process.StartTime.ToUniversalTime().Ticks.ToString() -eq $saved.startedAt) {
        return $process
    }
}

function Port-Open([int]$Number) {
    $socket = [Net.Sockets.TcpClient]::new()
    try {
        return $socket.ConnectAsync('127.0.0.1', $Number).Wait(300) -and $socket.Connected
    } catch {
        return $false
    } finally {
        $socket.Dispose()
    }
}

function Start-LocalProcess([string]$Name, [string]$File, [string[]]$Arguments, [int]$ListenPort, [string]$ReadyLine) {
    if (Port-Open $ListenPort) { throw "Le port $ListenPort est deja utilise par un autre processus." }
    $log = Join-Path $stateRoot "$Name.log"
    $errors = Join-Path $stateRoot "$Name.errors.log"
    $launch = @{
        FilePath = $File
        ArgumentList = $Arguments
        WorkingDirectory = $projectPath
        WindowStyle = 'Hidden'
        PassThru = $true
        RedirectStandardOutput = $log
        RedirectStandardError = $errors
    }
    $process = Start-Process @launch
    $deadline = [DateTime]::UtcNow.AddSeconds(20)
    while ([DateTime]::UtcNow -lt $deadline) {
        if ($process.HasExited) { throw "Impossible de lancer $Name. Consulte $errors." }
        if ((Port-Open $ListenPort) -and (-not $ReadyLine -or (Select-String -LiteralPath $log -Pattern $ReadyLine -Quiet))) {
            [pscustomobject]@{pid = $process.Id; startedAt = $process.StartTime.ToUniversalTime().Ticks.ToString(); deployment = $Deployment} |
                ConvertTo-Json | Set-Content -LiteralPath (Join-Path $stateRoot "$Name.json")
            return
        }
        Start-Sleep -Milliseconds 250
    }
    Stop-Process -InputObject $process -ErrorAction SilentlyContinue
    throw "$Name ne repond pas sur le port $ListenPort. Consulte $errors."
}

$bridge = Managed-Process 'bridge'
if ($Action -eq 'Pair') {
    if (-not $bridge) { throw 'Demarre la passerelle avec run.ps1 Start.' }
    Select-String -LiteralPath $bridgeLog -Pattern '^Code de jumelage : ' | Select-Object -Last 1 -ExpandProperty Line
    return
}
if ($Action -eq 'Status') {
    if ($bridge -and (Port-Open $Port)) {
        Write-Output "Passerelle disponible sur $localUrl"
        $wifiPortFile = Join-Path $stateRoot 'android-wifi-port.txt'
        if (Test-Path -LiteralPath $wifiPortFile) {
            $wifiPort = [int](Get-Content -Raw -LiteralPath $wifiPortFile)
            $lan = Get-Content -Raw -LiteralPath (Join-Path $stateRoot 'lan.json') | ConvertFrom-Json
            $wifi = 'http://{0}:{1}' -f $lan.address, $wifiPort
            try {
                $health = Invoke-RestMethod -Uri "$wifi/health" -TimeoutSec 2
                if (-not $health.codex_lan) { throw 'Relais Codex non disponible.' }
                Write-Output "APK Android : $wifi/codex-remote.apk"
            } catch {
                Write-Warning 'Le relais Wi-Fi 8765 ne repond pas. Relance publish-wifi.ps1.'
            }
        } else {
            Select-String -LiteralPath $bridgeLog -Pattern 'https://|/codex-remote-ca\.crt|/codex-remote\.apk' | Select-Object -ExpandProperty Line
        }
    } else {
        Write-Output 'Passerelle arretee.'
    }
    return
}
$lanFile = Join-Path $stateRoot 'lan.json'
$lanReady = $false
if ($Action -ne 'Stop' -and (Test-Path -LiteralPath $lanFile)) {
    $lan = Get-Content -Raw -LiteralPath $lanFile | ConvertFrom-Json
    $lanReady = [bool](Get-NetIPAddress -IPAddress $lan.address -ErrorAction SilentlyContinue)
}
if ($RequireLan -and $Action -ne 'Stop' -and -not $lanReady) {
    throw 'Adresse LAN indisponible. Le Planificateur de taches reessaiera au demarrage.'
}
$otherSession = $Action -eq 'StartInteractive' -and $bridge -and
    $bridge.SessionId -ne (Get-Process -Id $PID).SessionId
$otherDeployment = $false
if ($bridge -and $Deployment) {
    $otherDeployment = (Get-Content -Raw -LiteralPath (Join-Path $stateRoot 'bridge.json') | ConvertFrom-Json).deployment -ne $Deployment
}
if ($bridge -and ($Action -in @('Stop', 'Restart') -or $otherSession -or $otherDeployment)) {
    Stop-Process -InputObject $bridge
    if (-not $bridge.WaitForExit(5000)) { throw 'Arret de la passerelle incomplet.' }
    $bridge = $null
}
if ($Action -eq 'Stop') { return }
if ($Port -eq $CodexPort) { throw 'Les deux services doivent utiliser des ports distincts.' }

$projectPath = (Resolve-Path -LiteralPath $Project).Path
New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
$node = if ($NodePath -and (Test-Path -LiteralPath $NodePath -PathType Leaf)) { $NodePath }
    else { Find-Executable 'node' 'OpenAI.CodexPrimaryRuntime*' 'dependencies\node\bin\node.exe' }
$codex = if ($CodexPath -and (Test-Path -LiteralPath $CodexPath -PathType Leaf)) { $CodexPath }
    else { Find-Executable 'codex' 'OpenAI.Codex' 'app\resources\codex.exe' }
if (-not (Managed-Process 'codex') -or -not (Port-Open $CodexPort)) {
    if ([IO.Path]::GetExtension($codex) -eq '.js') {
        Start-LocalProcess 'codex' $node @(('"{0}"' -f $codex), 'app-server', '--listen', $codexUrl) $CodexPort
    } else {
        Start-LocalProcess 'codex' $codex @('app-server', '--listen', $codexUrl) $CodexPort
    }
}
if (-not $bridge) {
    # WinGet updates the persisted PATH even when this PowerShell session is already open.
    if (-not (Get-Command ffmpeg.exe -ErrorAction SilentlyContinue)) {
        $env:Path += ';' + [Environment]::GetEnvironmentVariable('Path', 'User') +
            ';' + [Environment]::GetEnvironmentVariable('Path', 'Machine')
    }
    $server = Join-Path $PSScriptRoot 'server.mjs'
    $bridgeArguments = @(
        ('"{0}"' -f $server), '--cwd', ('"{0}"' -f $projectPath), '--port', "$Port",
        '--codex-url', $codexUrl, '--state-dir', ('"{0}"' -f $stateRoot)
    )
    if (Test-Path -LiteralPath $lanFile) {
        if ($lanReady) {
            $bridgeArguments += '--lan'
            $lanNode = Join-Path $stateRoot 'codex-remote-node.exe'
            if (-not (Test-Path -LiteralPath $lanNode) -or
                (Get-FileHash -LiteralPath $lanNode).Hash -ne (Get-FileHash -LiteralPath $node).Hash) {
                Copy-Item -LiteralPath $node -Destination $lanNode -Force
            }
            $node = $lanNode
        } else {
            Write-Warning 'Adresse Wi-Fi indisponible. Relance enable-lan.ps1 si elle a change.'
        }
    }
    Start-LocalProcess 'bridge' $node $bridgeArguments $Port '^Code de jumelage : '
}
Write-Output "Passerelle disponible sur $localUrl"
Write-Output "CLI sur le meme serveur : codex --remote $codexUrl"
