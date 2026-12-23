param(
    [ValidateSet('Enable', 'Disable', 'Status')]
    [string]$Action = 'Status',
    [ValidateRange(1024, 65535)]
    [int]$HttpsPort = 8443,
    [ValidateRange(1, 65535)]
    [int]$Port = 4317
)

$ErrorActionPreference = 'Stop'
$command = Get-Command tailscale.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
$tailscale = if ($command) { $command.Source } else { Join-Path $env:ProgramFiles 'Tailscale\tailscale.exe' }
if (-not (Test-Path -LiteralPath $tailscale -PathType Leaf)) { throw 'Tailscale est introuvable.' }

$target = "http://127.0.0.1:$Port"
$httpsFlag = "--https=$HttpsPort"
$raw = & $tailscale serve status --json
if ($LASTEXITCODE) { throw 'Impossible de lire Tailscale Serve. Ouvre PowerShell en administrateur.' }
$config = ($raw -join "`n") | ConvertFrom-Json
$listeners = @($config.Web.PSObject.Properties | Where-Object { $_.Name -like "*:$HttpsPort" })
$funnel = $config.AllowFunnel.PSObject.Properties | Where-Object { $_.Name -like "*:$HttpsPort" -and $_.Value }
$foreground = $config.Foreground.PSObject.Properties | Where-Object {
    $_.Value.TCP.PSObject.Properties.Name -contains "$HttpsPort"
}
$tcp = $config.TCP.PSObject.Properties | Where-Object { $_.Name -eq "$HttpsPort" }
$handlers = @(if ($listeners.Count -eq 1) { $listeners[0].Value.Handlers.PSObject.Properties })
$published = $tcp.Value.HTTPS -and $handlers.Count -eq 1 -and
    $handlers[0].Name -eq '/' -and $handlers[0].Value.Proxy -ceq $target -and -not ($funnel -or $foreground)

if (-not $published -and ($tcp -or $listeners.Count -or $funnel -or $foreground)) {
    throw "Le port Tailscale $HttpsPort est deja configure pour un autre service. Choisis un autre -HttpsPort."
}
if ($Action -eq 'Status') {
    if ($published) { Write-Output ('https://{0}/ (reseau prive Tailscale)' -f $listeners[0].Name) }
    else { Write-Output "Acces Tailscale desactive sur le port $HttpsPort." }
    return
}
if ($Action -eq 'Disable') {
    if (-not $published) { return }
    & $tailscale serve --bg $httpsFlag $target off
    if ($LASTEXITCODE) { throw 'Impossible de desactiver Tailscale Serve.' }
    Write-Output "Acces Tailscale desactive sur le port $HttpsPort."
    return
}
if ($published) {
    Write-Output ('https://{0}/ (reseau prive Tailscale)' -f $listeners[0].Name)
    return
}

$requiresPairing = $false
try { Invoke-RestMethod -Uri "$target/codex-remote/api/host" -TimeoutSec 3 | Out-Null }
catch { $requiresPairing = [int]$_.Exception.Response.StatusCode -eq 401 }
if (-not $requiresPairing) {
    throw "Demarre ou redemarre la passerelle CodexRemote a jour sur le port local $Port."
}
& $tailscale serve --bg $httpsFlag $target
if ($LASTEXITCODE) { throw 'Impossible de lancer Tailscale Serve.' }
