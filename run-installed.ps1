param(
    [ValidateSet('Start', 'StartInteractive', 'Restart', 'Status', 'Pair', 'Stop', 'CLI')]
    [string]$Action = 'Status'
)

$ErrorActionPreference = 'Stop'
$state = $PSScriptRoot
if ($Action -eq 'CLI') {
    $settings = Get-Content -Raw -LiteralPath (Join-Path $state 'installed.json') | ConvertFrom-Json
    $remote = 'ws://127.0.0.1:4318'
    if ([IO.Path]::GetExtension($settings.codex) -eq '.js') {
        & $settings.node $settings.codex --remote $remote
    } else {
        & $settings.codex --remote $remote
    }
    exit $LASTEXITCODE
}
$lock = [Threading.Mutex]::new($false, "Global\CodexRemote-$([Security.Principal.WindowsIdentity]::GetCurrent().User.Value)")
$acquired = $false
try {
    try { $acquired = $lock.WaitOne([TimeSpan]::FromSeconds(60)) }
    catch [Threading.AbandonedMutexException] { $acquired = $true }
    if (-not $acquired) { throw 'Une autre operation CodexRemote est en cours.' }
    $settings = Get-Content -Raw -LiteralPath (Join-Path $state 'installed.json') | ConvertFrom-Json
    $release = Join-Path (Join-Path $state 'releases') $settings.deployment
    $options = @{
        Action = $Action; Project = $settings.project; StateDirectory = $state
        NodePath = $settings.node; CodexPath = $settings.codex; Deployment = $settings.deployment
        RequireLan = $true
    }
    if ($settings.node) { $env:Path = "$(Split-Path -Parent $settings.node);$env:Path" }
    & (Join-Path $release 'run.ps1') @options
} catch {
    if ($Action -in @('Start', 'StartInteractive', 'Restart')) {
        Add-Content -LiteralPath (Join-Path $state 'autostart.errors.log') -Value ('{0:s} {1}: {2}' -f (Get-Date), $Action, $_.Exception.Message)
    }
    throw
} finally {
    if ($acquired) { $lock.ReleaseMutex() }
    $lock.Dispose()
}
