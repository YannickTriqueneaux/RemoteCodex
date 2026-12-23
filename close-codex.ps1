param(
    [Parameter(Mandatory)][string]$StateDirectory,
    [Parameter(Mandatory)][uint32]$BridgeProcessId,
    [ValidatePattern('^[0-9]+:[0-9]+(,[0-9]+:[0-9]+)*$')][string]$Targets
)

$ErrorActionPreference = 'Stop'
$managed = Get-Content -Raw -LiteralPath (Join-Path $StateDirectory 'codex.json') | ConvertFrom-Json
$server = Get-Process -Id $managed.pid -ErrorAction SilentlyContinue
if (!$server -or $server.StartTime.ToUniversalTime().Ticks.ToString() -ne [string]$managed.startedAt) {
    throw 'Le serveur Codex de la passerelle ne peut pas etre identifie.'
}
$rows = Get-CimInstance Win32_Process -Property Name,ProcessId,ParentProcessId,SessionId,CreationDate
$byId = @{}
foreach ($row in $rows) { $byId[[uint32]$row.ProcessId] = $row }
$bridge = $byId[$BridgeProcessId]
$serverId = [uint32]$server.Id
if (!$bridge -or !$byId[$serverId]) { throw 'La passerelle ne peut pas etre identifiee.' }

function Get-Ancestors($Row) {
    $seen = [Collections.Generic.HashSet[uint32]]::new()
    while ($Row) {
        $parentId = [uint32]$Row.ParentProcessId
        $parent = $byId[$parentId]
        if (!$parent -or $parent.CreationDate -gt $Row.CreationDate -or !$seen.Add($parentId)) { break }
        $parentId
        $Row = $parent
    }
}

$protected = @($BridgeProcessId, $serverId) + @(Get-Ancestors $bridge) + @(Get-Ancestors $byId[$serverId])
$owner = [Security.Principal.WindowsIdentity]::GetCurrent().User.Value
$requested = if ($Targets) { $Targets.Split(',') }
$candidates = @(
    foreach ($row in $rows) {
        $id = [uint32]$row.ProcessId
        if ($row.Name -ne 'codex.exe' -or $row.SessionId -ne $bridge.SessionId -or $id -in $protected) { continue }
        $parents = @(Get-Ancestors $row)
        if ($BridgeProcessId -in $parents -or $serverId -in $parents) { continue }

        $process = Get-Process -Id $id -ErrorAction SilentlyContinue
        if (!$process) { continue }
        try {
            # Keep the Windows process object alive while checking its identity and closing it.
            $handle = $process.SafeHandle
            if ($handle.IsInvalid -or $process.ProcessName -ne 'codex') { continue }
            $started = $process.StartTime.ToUniversalTime()
            if ([Math]::Abs(($started - $row.CreationDate.ToUniversalTime()).Ticks) -ge 10) { continue }
            $key = '{0}:{1}' -f $id, $started.Ticks
            if ($Targets -and $key -notin $requested) { continue }
            $identity = Invoke-CimMethod -InputObject $row -MethodName GetOwnerSid
            if ($identity.ReturnValue -ne 0 -or $identity.Sid -ne $owner -or $process.HasExited) { continue }
            [pscustomobject]@{ key = $key; process = $process }
        } catch {
            # Other users and protected or terminated processes are left alone.
        }
    }
)
if (!$Targets) {
    ConvertTo-Json -InputObject @($candidates | ForEach-Object { $_.key }) -Compress
    return
}

foreach ($candidate in $candidates) {
    try { [void]$candidate.process.CloseMainWindow() } catch { }
}
if ($candidates.Count) { Start-Sleep -Milliseconds 2000 }
$closed = 0
$failed = 0
foreach ($candidate in $candidates) {
    try {
        if (!$candidate.process.HasExited) { $candidate.process.Kill() }
    } catch { }
}
$deadline = [DateTime]::UtcNow.AddSeconds(4)
foreach ($candidate in $candidates) {
    $remaining = [int][Math]::Max(0, ($deadline - [DateTime]::UtcNow).TotalMilliseconds)
    try {
        if ($candidate.process.WaitForExit($remaining)) { $closed++ } else { $failed++ }
    } catch { $failed++ }
}
@{ closed = $closed; failed = $failed } | ConvertTo-Json -Compress
