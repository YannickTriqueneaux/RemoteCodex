#requires -Version 7.0
param(
    [Parameter(Mandatory)][string]$Tower2,
    [Parameter(Mandatory)][string]$PythonExecutable,
    [string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'CodexRemote')
)

$ErrorActionPreference = 'Stop'
$repo = (Resolve-Path -LiteralPath $Tower2).Path
$python = (Resolve-Path -LiteralPath $PythonExecutable).Path
$state = [IO.Path]::GetFullPath($StateDirectory)
$lan = Get-Content -Raw -LiteralPath (Join-Path $state 'lan.json') | ConvertFrom-Json
$address = [Net.IPAddress]::Parse($lan.address)
$baseUrl = 'http://{0}:8765' -f $address
$apkUrl = "$baseUrl/codex-remote.apk"
$apk = Join-Path $state 'codex-remote.apk'
$directory = Join-Path $repo 'out\video-host'
$root = Join-Path $directory 'files'
$video = Join-Path $repo 'Tools\LocalCluster\serve_game_videos.py'
$destinyLore = Join-Path (Split-Path -Parent $PSScriptRoot) 'DestinyLore\site\dist'
$hasDestinyLore = Test-Path -LiteralPath (Join-Path $destinyLore 'index.html') -PathType Leaf
$grimgarPort = 0
$grimgarPortFile = Join-Path $state 'grimgar-wifi-port.txt'
if (Test-Path -LiteralPath $grimgarPortFile -PathType Leaf) {
    $grimgarPort = [int](Get-Content -Raw -LiteralPath $grimgarPortFile)
    if ($grimgarPort -lt 1024 -or $grimgarPort -gt 65535 -or $grimgarPort -eq 8765) {
        throw 'Port interne de Grimgar invalide.'
    }
}
if (-not (Test-Path -LiteralPath $root -PathType Container) -or -not (Test-Path -LiteralPath $video -PathType Leaf)) {
    throw 'Le serveur video de Tower2 est introuvable.'
}

function Read-HostHealth {
    try { Invoke-RestMethod -Uri "$baseUrl/health" -TimeoutSec 2 } catch { }
}

$health = Read-HostHealth
$recognizedRelay = $health.codex_lan -and $health.tls_port -eq $lan.httpsPort
$hasZelie = Test-Path -LiteralPath (Join-Path $directory 'zelie/index.html') -PathType Leaf
$hasHistoires = Test-Path -LiteralPath (Join-Path $directory 'histoires/index.html') -PathType Leaf
$hasBasile = Test-Path -LiteralPath (Join-Path $directory 'basile/index.html') -PathType Leaf
$hasMoka = Test-Path -LiteralPath (Join-Path $directory 'moka/index.html') -PathType Leaf
$hasVoyages = Test-Path -LiteralPath (Join-Path $directory 'voyages') -PathType Container
if ($recognizedRelay -and (($hasVoyages -and -not $health.voyages) -or ($hasHistoires -and -not $health.histoires) -or ($hasBasile -and -not $health.basile) -or ($hasMoka -and -not $health.moka) -or ($grimgarPort -and $health.grimgar_port -ne $grimgarPort) -or ($hasDestinyLore -and -not $health.destiny_lore) -or ($hasZelie -and -not $health.zelie))) {
    $previous = Get-Content -Raw -LiteralPath (Join-Path $directory 'server.json') | ConvertFrom-Json
    $listener = Get-NetTCPConnection -LocalAddress "$address" -LocalPort 8765 -State Listen
    $signalPath = [IO.Path]::GetFullPath($previous.shutdown_signal)
    $expectedSignal = Join-Path $directory ("shutdown-{0}.signal" -f $health.nonce)
    if ($health.nonce -notmatch '^[0-9a-f]{32}$' -or $previous.nonce -ne $health.nonce -or
        $listener.OwningProcess -ne $previous.process_id -or $signalPath -ne $expectedSignal) {
        throw 'Le relais actif ne correspond pas au serveur Tower2 enregistré.'
    }
    if (Get-NetTCPConnection -LocalAddress "$address" -LocalPort 8765 -State Established -ErrorAction SilentlyContinue) {
        throw "Transfert Wi-Fi en cours. Le relais a été conservé."
    }
    Set-Content -LiteralPath $signalPath -Value stop -Encoding ascii
    $stopDeadline = [DateTime]::UtcNow.AddSeconds(10)
    do {
        if (-not (Get-NetTCPConnection -LocalAddress "$address" -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue)) { break }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $stopDeadline)
    $recognizedRelay = $false
}

if (-not $recognizedRelay) {
    if (Get-NetTCPConnection -LocalPort 8765 -State Listen -ErrorAction SilentlyContinue) {
        throw 'Le port 8765 est deja utilise. Le serveur en cours a ete conserve.'
    }
    $nonce = [guid]::NewGuid().ToString('N')
    $signal = Join-Path $directory "shutdown-$nonce.signal"
    $legacyPath = Join-Path $directory 'legacy.json'
    $relay = Join-Path $PSScriptRoot 'wifi_download.py'
    $parameters = @('-B', $relay, '--root', $root, '--video-module', $video, '--address', "$address",
        '--nonce', $nonce, '--shutdown-file', $signal, '--apk', $apk, '--tls-port', "$($lan.httpsPort)")
    if ($hasDestinyLore) { $parameters += @('--destiny-lore', $destinyLore) }
    if ($grimgarPort) { $parameters += @('--grimgar-port', "$grimgarPort") }
    if (Test-Path -LiteralPath $legacyPath) {
        $legacy = (Get-Content -Raw -LiteralPath $legacyPath | ConvertFrom-Json).sha256
        if ($legacy -match '^[0-9a-f]{64}$' -and (Test-Path -LiteralPath (Join-Path $root "$legacy.mp4"))) {
            $parameters += @('--legacy-video', $legacy)
        }
    }
    $start = @{
        FilePath = $python
        ArgumentList = $parameters | ForEach-Object { '"{0}"' -f $_ }
        WindowStyle = 'Hidden'
        WorkingDirectory = $PSScriptRoot
        PassThru = $true
        RedirectStandardOutput = Join-Path $directory "$nonce.stdout.log"
        RedirectStandardError = Join-Path $directory "$nonce.stderr.log"
    }
    $process = Start-Process @start
    $deadline = [DateTime]::UtcNow.AddSeconds(15)
    do {
        if ($process.HasExited) { throw "Le relais Wi-Fi a quitte. Consulte $($start.RedirectStandardError)." }
        $health = Read-HostHealth
        if ($health.codex_lan -and $health.nonce -eq $nonce) { break }
        Start-Sleep -Milliseconds 200
    } while ([DateTime]::UtcNow -lt $deadline)
    if ($health.nonce -ne $nonce) {
        Set-Content -LiteralPath $signal -Value stop
        throw 'Le relais Wi-Fi ne repond pas.'
    }
    $record = @{
        version = 1; process_id = $process.Id; address = "$address"; port = 8765
        nonce = $nonce; base_url = $baseUrl; shutdown_signal = $signal
    }
    $pending = Join-Path $directory "$nonce.pending.json"
    $record | ConvertTo-Json | Set-Content -LiteralPath $pending
    [IO.File]::Move($pending, (Join-Path $directory 'server.json'), $true)
}

Set-Content -LiteralPath (Join-Path $state 'android-wifi-port.txt') -Value 8765 -Encoding ascii
Write-Output "APK Android : $apkUrl"
if ($grimgarPort) { Write-Output "Grimgar : $baseUrl/grimgar/" }
if ($hasDestinyLore) { Write-Output "Destiny Lore : $baseUrl/destiny-lore/" }
if ($hasZelie) { Write-Output "Zélie : $baseUrl/zelie/" }


if ($hasHistoires) { Write-Output "Histoires $baseUrl/histoires/" }
if ($hasBasile) { Write-Output "Basile $baseUrl/basile/" }
if ($hasMoka) { Write-Output "Moka $baseUrl/moka/" }
