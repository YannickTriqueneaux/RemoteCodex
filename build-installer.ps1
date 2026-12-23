param(
    [string]$Output = (Join-Path $PSScriptRoot 'CodexRemote-Windows.zip')
)

$ErrorActionPreference = 'Stop'
$files = @(
    'install.cmd', 'install.ps1', 'run-installed.ps1', 'codex-remote.cmd', 'run.ps1', 'enable-lan.ps1',
    'tailscale.cmd', 'tailscale.ps1',
    'server.mjs', 'codex.mjs', 'catalog.mjs', 'sessions.mjs', 'media.mjs', 'screen.mjs', 'screen-video.mjs', 'relay.mjs',
    'codex-close.mjs', 'capture-screen.ps1', 'screen-input.ps1', 'close-codex.ps1', 'voice.mjs', 'setup-voice.ps1', 'public', 'README.md'
)
$sources = $files | ForEach-Object { Join-Path $PSScriptRoot $_ }
Compress-Archive -LiteralPath $sources -DestinationPath $Output -Force
Get-Item -LiteralPath $Output | Select-Object FullName, Length
