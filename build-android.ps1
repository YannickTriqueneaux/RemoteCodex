#requires -Version 7.0
param(
    [string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'CodexRemote'),
    [string]$JavaHome,
    [string]$BuildTools,
    [string]$AndroidJar
)

$ErrorActionPreference = 'Stop'
$state = [IO.Path]::GetFullPath($StateDirectory)
$tools = Join-Path $state 'android-tools'
if (-not $JavaHome) {
    $JavaHome = (Get-ChildItem -LiteralPath (Join-Path $tools 'jdk') -Directory |
        Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'bin\javac.exe') } | Select-Object -First 1).FullName
}
if (-not $BuildTools) {
    $BuildTools = (Get-ChildItem -LiteralPath (Join-Path $tools 'build-tools') -Directory |
        Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'aapt2.exe') } | Select-Object -First 1).FullName
}
if (-not $AndroidJar) {
    $AndroidJar = (Get-ChildItem -LiteralPath (Join-Path $tools 'platform') -Filter 'android.jar' -Recurse -File |
        Select-Object -First 1).FullName
}

$java = Join-Path $JavaHome 'bin\java.exe'
$compiler = Join-Path $JavaHome 'bin\javac.exe'
$jar = Join-Path $JavaHome 'bin\jar.exe'
$keytool = Join-Path $JavaHome 'bin\keytool.exe'
$aapt = Join-Path $BuildTools 'aapt2.exe'
$align = Join-Path $BuildTools 'zipalign.exe'
$dex = Join-Path $BuildTools 'lib\d8.jar'
$signer = Join-Path $BuildTools 'lib\apksigner.jar'
$lan = Get-Content -Raw -LiteralPath (Join-Path $state 'lan.json') | ConvertFrom-Json
$ip = [Net.IPAddress]::Parse($lan.address)
$wifiPortFile = Join-Path $state 'android-wifi-port.txt'
$appPort = $lan.httpsPort
$downloadPort = $lan.certificatePort
if (Test-Path -LiteralPath $wifiPortFile) {
    $appPort = $downloadPort = [int](Get-Content -Raw -LiteralPath $wifiPortFile)
}
if ($ip.AddressFamily -ne [Net.Sockets.AddressFamily]::InterNetwork -or $appPort -lt 1 -or $appPort -gt 65535) {
    throw 'Configuration HTTPS locale invalide.'
}
$authority = Join-Path $state 'codex-remote-ca.crt'
foreach ($file in @($java,$compiler,$jar,$keytool,$aapt,$align,$dex,$signer,$AndroidJar,$authority)) {
    if (-not (Test-Path -LiteralPath $file -PathType Leaf)) { throw "Fichier requis introuvable : $file" }
}

function Invoke-BuildTool([string]$File, [string[]]$Arguments) {
    & $File @Arguments
    if ($LASTEXITCODE) { throw "$([IO.Path]::GetFileName($File)) a echoue (code $LASTEXITCODE)." }
}

$versionFile = Join-Path $state 'android-version.txt'
$version = 1
if (Test-Path -LiteralPath $versionFile) { $version = 1 + [int](Get-Content -Raw -LiteralPath $versionFile) }
$signingKey = Join-Path $state 'android-signing.p12'
$passwordFile = Join-Path $state 'android-signing.dpapi'
$scope = [Security.Cryptography.DataProtectionScope]::CurrentUser
if (Test-Path -LiteralPath $passwordFile) {
    $passwordBytes = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($passwordFile), $null, $scope)
} else {
    if (Test-Path -LiteralPath $signingKey) { throw 'Le mot de passe de la cle de signature est introuvable.' }
    $passwordBytes = [Text.Encoding]::UTF8.GetBytes([Convert]::ToHexString([Security.Cryptography.RandomNumberGenerator]::GetBytes(32)))
    [IO.File]::WriteAllBytes($passwordFile, [Security.Cryptography.ProtectedData]::Protect($passwordBytes, $null, $scope))
}

$previousPassword = $env:CODEX_REMOTE_ANDROID_SIGNING_PASSWORD
$env:CODEX_REMOTE_ANDROID_SIGNING_PASSWORD = [Text.Encoding]::UTF8.GetString($passwordBytes)
$stage = Join-Path $state ('android-build-' + [guid]::NewGuid().ToString('N'))
$source = Join-Path $PSScriptRoot 'android'
try {
    if (-not (Test-Path -LiteralPath $signingKey)) {
        Invoke-BuildTool $keytool @('-genkeypair','-keystore',$signingKey,'-storetype','PKCS12','-alias','codex-remote',
            '-keyalg','RSA','-keysize','2048','-validity','10000','-dname','CN=Codex Remote LAN',
            '-storepass:env','CODEX_REMOTE_ANDROID_SIGNING_PASSWORD')
    }
    foreach ($folder in @('res\drawable-nodpi','res\raw','res\xml','classes','dex')) {
        New-Item -ItemType Directory -Path (Join-Path $stage $folder) -Force | Out-Null
    }
    Copy-Item -LiteralPath (Join-Path $PSScriptRoot 'public\icon-192.png') -Destination (Join-Path $stage 'res\drawable-nodpi\app_icon.png')
    Copy-Item -LiteralPath $authority -Destination (Join-Path $stage 'res\raw\pc_ca.crt')
    $security = (Get-Content -Raw -LiteralPath (Join-Path $source 'network_security.xml')).Replace('PC_ADDRESS', $ip.ToString())
    [IO.File]::WriteAllText((Join-Path $stage 'res\xml\network_security.xml'), $security)
    $endpoint = Join-Path $stage 'BuildEndpoint.java'
    $url = 'https://{0}:{1}/' -f $ip, $appPort
    [IO.File]::WriteAllText($endpoint, ('package com.codexremote.lan; final class BuildEndpoint {{ static final String URL = "{0}"; }}' -f $url))

    $compiled = Join-Path $stage 'compiled.zip'
    $unsigned = Join-Path $stage 'unsigned.apk'
    $aligned = Join-Path $stage 'aligned.apk'
    $classes = Join-Path $stage 'classes.jar'
    $signed = Join-Path $stage 'codex-remote.apk'
    Invoke-BuildTool $aapt @('compile','--dir',(Join-Path $stage 'res'),'-o',$compiled)
    Invoke-BuildTool $aapt @('link','-I',$AndroidJar,'--manifest',(Join-Path $source 'AndroidManifest.xml'),
        '--min-sdk-version','26','--target-sdk-version','34','--version-code',"$version",'--version-name',"1.0.$version",'-o',$unsigned,$compiled)
    Invoke-BuildTool $compiler @('--release','8','-encoding','UTF-8','-classpath',$AndroidJar,'-d',(Join-Path $stage 'classes'),
        (Join-Path $source 'MainActivity.java'),$endpoint)
    Invoke-BuildTool $jar @('--create','--file',$classes,'-C',(Join-Path $stage 'classes'),'.')
    Invoke-BuildTool $java @('-cp',$dex,'com.android.tools.r8.D8','--lib',$AndroidJar,'--min-api','26','--output',(Join-Path $stage 'dex'),$classes)
    $archive = [IO.Compression.ZipFile]::Open($unsigned, [IO.Compression.ZipArchiveMode]::Update)
    try {
        [void][IO.Compression.ZipFileExtensions]::CreateEntryFromFile($archive, (Join-Path $stage 'dex\classes.dex'), 'classes.dex')
    } finally { $archive.Dispose() }
    Invoke-BuildTool $align @('-f','4',$unsigned,$aligned)
    Invoke-BuildTool $java @('-jar',$signer,'sign','--ks',$signingKey,'--ks-key-alias','codex-remote',
        '--ks-pass','env:CODEX_REMOTE_ANDROID_SIGNING_PASSWORD','--v4-signing-enabled','false','--out',$signed,$aligned)
    Invoke-BuildTool $java @('-jar',$signer,'verify','--verbose',$signed)
    Invoke-BuildTool $aapt @('dump','badging',$signed) | Select-Object -First 5

    $published = Join-Path $state 'codex-remote.apk'
    [IO.File]::Move($signed,$published,$true)
    Set-Content -LiteralPath $versionFile -Value $version -Encoding ascii
    Get-FileHash -LiteralPath $published -Algorithm SHA256 | Select-Object -ExpandProperty Hash
    Write-Output ('APK : http://{0}:{1}/codex-remote.apk' -f $ip,$downloadPort)
} finally {
    $env:CODEX_REMOTE_ANDROID_SIGNING_PASSWORD = $previousPassword
    if (Test-Path -LiteralPath $stage) {
        $actual = (Resolve-Path -LiteralPath $stage).Path
        if ($actual -ne $stage -or (Split-Path -Parent $actual) -ne $state) { throw 'Dossier de compilation temporaire inattendu.' }
        Remove-Item -LiteralPath $actual -Recurse -Force
    }
}
