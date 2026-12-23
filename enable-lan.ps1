param(
    [string]$Address,
    [ValidateRange(1024, 65535)]
    [int]$HttpsPort = 4320,
    [ValidateRange(1024, 65535)]
    [int]$CertificatePort = 4319,
    [string]$StateDirectory = (Join-Path $env:LOCALAPPDATA 'CodexRemote'),
    [switch]$Firewall
)

$ErrorActionPreference = 'Stop'
$stateRoot = [IO.Path]::GetFullPath($StateDirectory)
$configFile = Join-Path $stateRoot 'lan.json'
$privateIPv4 = '^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.)'

if ($Firewall) {
    $admin = [Security.Principal.WindowsPrincipal]::new([Security.Principal.WindowsIdentity]::GetCurrent())
    if (-not $admin.IsInRole([Security.Principal.WindowsBuiltInRole]::Administrator)) {
        throw 'Ouvre PowerShell en mode administrateur pour appliquer la regle de pare-feu.'
    }
    $config = Get-Content -Raw -LiteralPath $configFile | ConvertFrom-Json
    $network = Get-NetIPAddress -AddressFamily IPv4 -IPAddress $config.address | Select-Object -First 1
    if (-not $network -or $network.IPAddress -notmatch $privateIPv4) { throw 'Adresse locale invalide.' }
    if ($network.PrefixLength -le 0 -or $network.PrefixLength -ge 32) {
        throw "L'adresse $($config.address)/$($network.PrefixLength) ne definit pas un sous-reseau joignable. Relance install.cmd avec l'adresse Wi-Fi ou Ethernet."
    }
    $bytes = [Net.IPAddress]::Parse($network.IPAddress).GetAddressBytes()
    for ($index = 0; $index -lt $bytes.Length; $index++) {
        $bits = [Math]::Min(8, [Math]::Max(0, $network.PrefixLength - 8 * $index))
        $mask = 256 - [int][Math]::Pow(2, 8 - $bits)
        $bytes[$index] = $bytes[$index] -band $mask
    }
    $subnet = '{0}/{1}' -f [Net.IPAddress]::new($bytes), $network.PrefixLength
    $ports = @($config.httpsPort, $config.certificatePort)
    $relayFile = Join-Path $stateRoot 'relays.json'
    if (Test-Path -LiteralPath $relayFile) {
        $relays = Get-Content -Raw -LiteralPath $relayFile | ConvertFrom-Json
        $ports += @($relays | ForEach-Object { $_.port })
    }
    $rule = @{
        Name = 'CodexRemote-LAN'
        Direction = 'Inbound'
        Action = 'Allow'
        Protocol = 'TCP'
        LocalAddress = $network.IPAddress
        LocalPort = $ports
        RemoteAddress = $subnet
        InterfaceAlias = $network.InterfaceAlias
        Program = (Join-Path $stateRoot 'codex-remote-node.exe')
        Profile = 'Any'
    }
    if (Get-NetFirewallRule -Name $rule.Name -ErrorAction SilentlyContinue) {
        Set-NetFirewallRule @rule -Enabled True
    } else {
        New-NetFirewallRule @rule -DisplayName 'Codex Remote (reseau local)' | Out-Null
    }
    Write-Output "Pare-feu configure pour $subnet."
    return
}

if ($HttpsPort -eq $CertificatePort) { throw 'Choisis deux ports differents.' }
if (-not $Address) {
    $hardware = @{ Expression = { [bool]$_.NetAdapter.HardwareInterface }; Descending = $true }
    $gateway = @{ Expression = { [bool]$_.IPv4DefaultGateway }; Descending = $true }
    $Address = Get-NetIPConfiguration | Sort-Object $hardware, $gateway |
        ForEach-Object { $_.IPv4Address } | Where-Object {
            $_.IPAddress -match $privateIPv4 -and $_.PrefixLength -gt 0 -and $_.PrefixLength -lt 32
        } | Select-Object -First 1 -ExpandProperty IPAddress
}
$network = if ($Address -match $privateIPv4) {
    Get-NetIPAddress -AddressFamily IPv4 -IPAddress $Address -ErrorAction SilentlyContinue | Select-Object -First 1
}
if (-not $network -or $network.PrefixLength -le 0 -or $network.PrefixLength -ge 32) {
    throw 'Indique l adresse IPv4 Wi-Fi ou Ethernet de ce PC avec -Address. Elle doit appartenir a un sous-reseau local.'
}
New-Item -ItemType Directory -Path $stateRoot -Force | Out-Null
if ($PSVersionTable.PSEdition -eq 'Desktop') { Add-Type -AssemblyName System.Security }

function Write-Pem([string]$Path, [string]$Label, [byte[]]$Bytes) {
    $body = [Convert]::ToBase64String($Bytes, [Base64FormattingOptions]::InsertLineBreaks)
    $lines = @("-----BEGIN $Label-----", $body, "-----END $Label-----")
    [IO.File]::WriteAllLines($Path, $lines)
}

$issuerName = 'CN=Codex Remote ' + ($env:COMPUTERNAME -replace '[^a-zA-Z0-9-]', '') + ' Local CA'
$algorithm = [Security.Cryptography.HashAlgorithmName]::SHA256
$padding = [Security.Cryptography.RSASignaturePadding]::Pkcs1
$keyStorage = [Security.Cryptography.X509Certificates.X509KeyStorageFlags]::EphemeralKeySet
$protection = [Security.Cryptography.DataProtectionScope]::CurrentUser
$issuerKey = Join-Path $stateRoot 'lan-ca.dpapi'
$rootType = [Security.Cryptography.X509Certificates.X509ContentType]::Cert
$now = [DateTimeOffset]::UtcNow

if (Test-Path -LiteralPath $issuerKey) {
    $sealed = [IO.File]::ReadAllBytes($issuerKey)
    $pfx = [Security.Cryptography.ProtectedData]::Unprotect($sealed, $null, $protection)
    $issuer = [Security.Cryptography.X509Certificates.X509Certificate2]::new($pfx, [string]::Empty, $keyStorage)
} else {
    $rsa = [Security.Cryptography.RSACng]::new(3072)
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new($issuerName, $rsa, $algorithm, $padding)
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($true, $true, 0, $true))
    $usage = [Security.Cryptography.X509Certificates.X509KeyUsageFlags]'KeyCertSign, CrlSign'
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509KeyUsageExtension]::new($usage, $true))
    $issuer = $request.CreateSelfSigned($now.AddDays(-1), $now.AddYears(3))
    $pfx = $issuer.Export([Security.Cryptography.X509Certificates.X509ContentType]::Pfx)
    [IO.File]::WriteAllBytes($issuerKey, [Security.Cryptography.ProtectedData]::Protect($pfx, $null, $protection))
    $rsa.Dispose()
}

$key = [Security.Cryptography.RSACng]::new(2048)
try {
    $request = [Security.Cryptography.X509Certificates.CertificateRequest]::new("CN=$Address", $key, $algorithm, $padding)
    $names = [Security.Cryptography.X509Certificates.SubjectAlternativeNameBuilder]::new()
    $names.AddIpAddress([Net.IPAddress]::Parse($Address))
    $request.CertificateExtensions.Add($names.Build())
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509BasicConstraintsExtension]::new($false, $false, 0, $true))
    $usages = [Security.Cryptography.OidCollection]::new()
    [void]$usages.Add([Security.Cryptography.Oid]::new('1.3.6.1.5.5.7.3.1'))
    $request.CertificateExtensions.Add([Security.Cryptography.X509Certificates.X509EnhancedKeyUsageExtension]::new($usages, $false))
    $expiry = [DateTimeOffset]::new($issuer.NotAfter.ToUniversalTime()).AddDays(-1)
    if ($expiry -lt $now.AddDays(2)) { throw 'Le certificat de confiance local doit etre renouvele.' }
    if ($now.AddDays(180) -lt $expiry) { $expiry = $now.AddDays(180) }
    $serial = [byte[]]::new(16)
    $rng = [Security.Cryptography.RandomNumberGenerator]::Create()
    try { $rng.GetBytes($serial) } finally { $rng.Dispose() }
    $certificate = $request.Create($issuer, $now.AddHours(-2), $expiry, $serial)
    try {
        Write-Pem (Join-Path $stateRoot 'lan-server.pem') 'CERTIFICATE' ($certificate.Export($rootType))
        Write-Pem (Join-Path $stateRoot 'lan-server-key.pem') 'PRIVATE KEY' ($key.Key.Export([Security.Cryptography.CngKeyBlobFormat]::Pkcs8PrivateBlob))
    } finally {
        $certificate.Dispose()
    }
    [IO.File]::WriteAllBytes((Join-Path $stateRoot 'codex-remote-ca.crt'), $issuer.Export($rootType))
    $config = @{address = $Address; httpsPort = $HttpsPort; certificatePort = $CertificatePort} | ConvertTo-Json
    [IO.File]::WriteAllText($configFile, $config)
} finally {
    $key.Dispose()
    $issuer.Dispose()
}

Write-Output ("Certificat Android : http://{0}:{1}/codex-remote-ca.crt" -f $Address, $CertificatePort)
Write-Output ("Application Android : https://{0}:{1}" -f $Address, $HttpsPort)
