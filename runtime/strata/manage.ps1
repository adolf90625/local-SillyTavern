#Requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateSet('start','stop','check','status','sync')][string]$Action = 'status',
    [ValidateSet('daily','narrative','writer','compact','fast','balanced','long','offload')][string]$Route = 'daily',
    [ValidatePattern('^(active|\d+\.\d+\.\d+)$')][string]$Engine,
    [switch]$DryRun,
    [string]$ExpectedRun
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\..\tavern-gemma4-rp\gpu-runtime.ps1"
. "$PSScriptRoot\ownership.ps1"
$root = [IO.Path]::GetFullPath("$PSScriptRoot\..\..")
$catalog = Get-Content -LiteralPath "$root\extensions\local-profile-switch\routes.json" -Raw | ConvertFrom-Json -AsHashtable
$Worker = Join-Path $PSScriptRoot 'worker.py'
$Python = Join-Path (Get-LocalSetting 'STRATA_HOME') 'terminal\current\python\python.exe'
$StateDir = Get-LocalSetting 'ST_RUNTIME_DIR'
$store = Join-Path $StateDir 'strata'
$record = Join-Path $store 'current.json'
$loading = Join-Path $store 'loading.json'
$Route = $Route.ToLowerInvariant()
if (!$Engine) { $Engine = if ($env:ST_TAVERN_ENGINE) { $env:ST_TAVERN_ENGINE } else { 'active' } }
if ($Engine -cnotmatch '^(active|\d+\.\d+\.\d+)$') { throw 'Invalid engine preference.' }
function Assert-ExternalPath($Path) {
    $rel = [IO.Path]::GetRelativePath($root, $Path)
    if (![IO.Path]::IsPathRooted($rel) -and $rel -notmatch '^\.\.([\\/]|$)') { throw 'Use a private directory outside this repository.' }
}
Assert-ExternalPath $store
$target = $null
if ($env:ST_SWITCH_DIR -and $Action -notin 'stop','status') {
    $dir = Get-LocalSetting 'ST_SWITCH_DIR'
    Assert-ExternalPath $dir
    $target = Join-Path $dir 'target.json'
    if ((Split-Path $dir -Leaf) -cne 'local-profile-switch' -or !(Test-Path -LiteralPath "$dir\routes.json") -or
        (Get-FileHash -LiteralPath "$dir\routes.json").Hash -ne (Get-FileHash -LiteralPath "$root\extensions\local-profile-switch\routes.json").Hash) {
        throw 'Install the matching local-profile-switch extension before enabling sync.'
    }
}
if ($env:ST_SWITCH_DIR -and $Action -eq 'stop') {
    $candidate = Get-LocalSetting 'ST_SWITCH_DIR'
    Assert-ExternalPath $candidate
    if ((Split-Path $candidate -Leaf) -ceq 'local-profile-switch') { $target = Join-Path $candidate 'target.json' }
}
function Send-RouteTicket($Name, $Id) {
    if (!$target) { Write-Host 'Profile sync disabled. Select the connection in Tavern.'; return }
    $request = @{ route=$Name; id=[guid]::NewGuid().ToString('N'); run=$Id; until=[DateTimeOffset]::UtcNow.ToUnixTimeSeconds()+120 }
    Write-TaskText $target ($request | ConvertTo-Json -Compress)
}
function Read-StrataFile($File) {
    $item = Get-Item -LiteralPath $File -Force
    if ($item.PSIsContainer -or ($item.Attributes -band [IO.FileAttributes]::ReparsePoint) -or $item.Length -gt 2MB) {
        throw 'Invalid ownership evidence.'
    }
    return [IO.File]::ReadAllText($item.FullName) | ConvertFrom-Json -AsHashtable
}
function Confirm-Worker($Stamp) {
    if ($Stamp.id -cnotmatch '^[a-f0-9]{32}$' -or !$catalog.Contains($Stamp.route)) { throw 'Invalid worker record.' }
    $r = $catalog[$Stamp.route]
    $run = Join-Path $store $Stamp.id
    if (Test-Path -LiteralPath "$run\stop") { throw 'Stop already pending.' }
    $ready = Read-StrataFile "$run\ready.json"
    $cfg = Read-StrataFile "$run\config.json"
    $listener = Get-LoopbackOwner $r.port
    if (!$listener -or $listener.OwningProcess -ne $Stamp.pid) { throw 'Listener changed. No takeover.' }
    $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)"
    $status = Read-LocalJson $r.port '/v1/status' 6000
    Assert-StrataIdentity $Stamp $r $ready $cfg $listener $proc $status $Python $Worker $run
    return $ready.instance_id
}
function Request-Exit($Run) {
    [IO.File]::Open((Join-Path $Run 'stop'),'CreateNew','Write','None').Dispose()
}
if ($DryRun -and $Action -notin 'stop','check') { throw 'Use check before starting.' }
function Test-CompletedStop($Stamp) {
    if ($Stamp.id -cnotmatch '^[a-f0-9]{32}$' -or !$catalog.Contains($Stamp.route) -or
        !$Stamp.instance -or ($Stamp.pid -isnot [long] -and $Stamp.pid -isnot [int]) -or $Stamp.pid -le 0) { return $false }
    $dir = Join-Path $store $Stamp.id
    if (!(Test-Path -LiteralPath "$dir\stop" -PathType Leaf) -or (Test-Path -LiteralPath "$dir\ready.json")) { return $false }
    if ($catalog[$Stamp.route].port -in (Get-ListeningPorts)) { return $false }
    if (Get-CimInstance Win32_Process -Filter "ProcessId=$($Stamp.pid)" -ErrorAction Stop) { return $false }
    return ((Read-StrataFile $record).id -ceq $Stamp.id)
}
function Clear-StartupRecord($Id) {
    if (!(Test-Path -LiteralPath $loading)) { return }
    if ((Read-StrataFile $loading).id -cne $Id) { throw 'Startup record changed.' }
    if (!$DryRun) { [IO.File]::Delete($loading) }
}
function Assert-AbandonedStart($Pending) {
    if (!$catalog.Contains($Pending.route) -or $Pending.id -cnotmatch '^[a-f0-9]{32}$' -or
        "$($Pending.controller)" -cnotmatch '^[1-9][0-9]*$') { throw 'Invalid startup record.' }
    $dir = Join-Path $store $Pending.id
    $workers = Get-CimInstance Win32_Process -Filter "Name='python.exe'" -ErrorAction Stop
    if ((Get-CimInstance Win32_Process -Filter "ProcessId=$($Pending.controller)" -ErrorAction Stop) -or
        ($workers | Where-Object { $_.CommandLine -like "*$($Pending.id)*" }) -or
        ($Pending.worker -and ($workers.ProcessId -contains $Pending.worker)) -or
        (Test-Path -LiteralPath "$dir\ready.json") -or $catalog[$Pending.route].port -in (Get-ListeningPorts)) {
        throw 'Startup may still be active. No changes made.'
    }
}
$launching = $null
if ($Action -eq 'stop' -and (Test-Path -LiteralPath $loading)) {
    try { $launching = Read-StrataFile $loading }
    catch { if (Test-Path -LiteralPath $loading) { throw } }
}
if ($launching) {
    if ($launching.id -cnotmatch '^[a-f0-9]{32}$' -or ($ExpectedRun -and $ExpectedRun -cne $launching.id)) {
        throw 'Startup identity changed. No takeover.'
    }
    $ExpectedRun = $launching.id
    Write-Host 'Loading in progress. Waiting to verify this specific worker.'
}
if ($Action -in 'start','check') {
    $probe = @(& $Python -I -B -X utf8 -u $Worker check $Route $Engine)
    if ($LASTEXITCODE -or $probe[-1] -cnotmatch '^\d+\.\d+\.\d+$') { throw 'Strata preflight failed.' }
    $Engine = $probe[-1]
    Write-Host "Validated $Route on engine $Engine"
    if ($Action -eq 'check') { return }
}
# Stop can arrive during a 340 s startup plus up to 35 s of draining.
$lock = if ($Action -eq 'stop') { Enter-GpuLauncher -WaitSeconds 420 } else { Enter-GpuLauncher }
try {
    if ($Action -ne 'start') {
        if (!(Test-Path -LiteralPath $record)) {
            if ($launching -and (Test-Path -LiteralPath $loading)) {
                Assert-AbandonedStart $launching
                Clear-StartupRecord $launching.id
                if (!$DryRun) { Clear-LocalComfyBlock }
                Write-Host 'Abandoned startup verified. No active model found.'
                return $launching.id
            }
            if ($ExpectedRun -or $Action -eq 'sync') { throw 'No matching managed worker.' }
            Write-Host 'No managed Strata worker. Other listeners are preserved.'
            return
        }
        $stamp = Read-StrataFile $record
        if (!$stamp.instance -or ($ExpectedRun -and $stamp.id -cne $ExpectedRun)) { throw 'Managed instance changed.' }
        if ($Action -eq 'stop' -and (Test-CompletedStop $stamp)) {
            if (!$DryRun) {
                Clear-StartupRecord $stamp.id
                [IO.File]::Delete($record)
                Clear-LocalComfyBlock
                Write-Host 'Previous shutdown verified. Released its stale record.'
            } else { Write-Host 'Previous shutdown verified. Stale record can be released.' }
            return $stamp.id
        }
        $null = Confirm-Worker $stamp
        $current = $catalog[$stamp.route]
        if ($Action -eq 'sync') {
            if ($catalog[$Route].model -cne $current.model -or $catalog[$Route].context -ne $current.context -or
                $catalog[$Route].kv -cne $current.kv) { throw 'Stop and restart to change engine configuration.' }
            Send-RouteTicket $Route $stamp.id
            return
        }
        if ($Action -eq 'status' -or $DryRun) {
            Write-Host "Managed, verified and idle on $($current.port)."
            return $stamp.id
        }
        $run = Join-Path $store $stamp.id
        $p = Get-Process -Id $stamp.pid
        try {
            [void]$p.Handle
            $null = Confirm-Worker $stamp
            if ($p.HasExited -or (Read-StrataFile $record).id -cne $stamp.id) { throw 'Worker changed.' }
            if ($target -and (Test-Path -LiteralPath $target)) {
                try {
                    if ((Read-StrataFile $target).run -ceq $stamp.id) { Write-TaskText $target '{}' }
                } catch { Write-Warning 'Could not clear the optional short-lived ticket.' }
            }
            Request-Exit $run
            if (!$p.WaitForExit(35000) -or $current.port -in (Get-ListeningPorts)) { throw 'Shutdown not confirmed. No force stop.' }
        } finally { $p.Dispose() }
        Clear-StartupRecord $stamp.id
        [IO.File]::Delete($record)
        Clear-LocalComfyBlock
        Write-Host 'Managed Strata worker stopped.'
        return
    }
    Assert-FreeGpuSlots (Get-ListeningPorts)
    if (Test-Path -LiteralPath $record) { throw 'Existing record. Verify the previous instance before starting.' }
    if ((Get-VramMiB).Free -lt 17408 -or (Get-CimInstance Win32_OperatingSystem).FreePhysicalMemory -lt 24MB) {
        throw 'Reference configuration requires 17 GiB free VRAM and 24 GiB free RAM.'
    }
    if (Test-Path -LiteralPath $loading) {
        $pending = Read-StrataFile $loading
        Assert-AbandonedStart $pending
        Clear-StartupRecord $pending.id
    }
    $id = [guid]::NewGuid().ToString('N')
    $run = Join-Path $store $id
    [void][IO.Directory]::CreateDirectory($run)
    Set-LocalComfyBlock
    $p = $null
    $committed = $false
    try {
        Write-TaskText $loading (@{ id=$id; route=$Route; controller=$PID } | ConvertTo-Json -Compress)
        $argsList = @('-I','-B','-X','utf8','-u',('"' + $Worker + '"'),'serve',$Route,$Engine,('"' + $run + '"'))
        $p = Start-Process -FilePath $Python -ArgumentList $argsList -WorkingDirectory $run -WindowStyle Hidden -PassThru
        Write-TaskText $loading (@{ id=$id; route=$Route; controller=$PID; worker=$p.Id; workerTicks=$p.StartTime.ToUniversalTime().Ticks.ToString() } | ConvertTo-Json -Compress)
        $clock = [Diagnostics.Stopwatch]::StartNew()
        while (!(Test-Path -LiteralPath "$run\ready.json")) {
            if ($p.HasExited -or $clock.Elapsed.TotalSeconds -gt 340) { throw 'Startup failed. Check private worker logs.' }
            Start-Sleep -Milliseconds 400
        }
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$($p.Id)"
        $stamp = @{ id=$id; route=$Route; engine=$Engine; pid=$p.Id; ticks=$proc.CreationDate.ToUniversalTime().Ticks.ToString() }
        $stamp.instance = Confirm-Worker $stamp
        Write-TaskText $record ($stamp | ConvertTo-Json -Compress)
        $committed = $true
        Send-RouteTicket $Route $id
        Write-Host "Ready on loopback port $($catalog[$Route].port)."
    } finally {
        try {
            if (!$committed) {
                if ($p -and !$p.HasExited) {
                    Request-Exit $run
                    if (!$p.WaitForExit(35000)) { throw 'Startup cancelled. Worker is still draining.' }
                }
                Clear-LocalComfyBlock
            }
            Clear-StartupRecord $id
        } finally {
            if ($p) { $p.Dispose() }
        }
    }
} finally { Exit-GpuLauncher $lock }
