param([string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'CodexRemote'))

$ErrorActionPreference = 'Stop'
$stateRoot = [IO.Path]::GetFullPath($StateDirectory)
$vswhere = Join-Path ([Environment]::GetFolderPath('ProgramFilesX86')) 'Microsoft Visual Studio\Installer\vswhere.exe'
$vs = & $vswhere -latest -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
if (-not $vs) { throw 'Les outils de compilation Visual Studio sont introuvables.' }
& "$vs\Common7\Tools\Launch-VsDevShell.ps1" -Arch amd64 -HostArch amd64 -SkipAutomaticLocation

New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
$buildId = [guid]::NewGuid().ToString('N')
$object = Join-Path $stateRoot "screen-$buildId.obj"
$output = Join-Path $stateRoot "screen-$buildId.exe"
$destination = Join-Path $stateRoot 'screen-capture.exe'
try {
    & cl.exe /nologo /EHsc /std:c++17 /O2 /MT "/Fo$object" "/Fe$output" (Join-Path $PSScriptRoot 'capture-screen.cpp') /link d3d11.lib windowsapp.lib user32.lib gdiplus.lib ole32.lib
    if ($LASTEXITCODE) { throw "La compilation de la capture a echoue ($LASTEXITCODE)." }
    [IO.File]::Move($output, $destination, $true)
    Write-Output "Capture Windows Graphics Capture : $destination"
} finally {
    Remove-Item -LiteralPath $object,$output -ErrorAction SilentlyContinue
}
