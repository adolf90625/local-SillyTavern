$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\..\..\runtime\strata\ownership.ps1"
$GpuModelPorts = @(8095,8096,8097,8098,8099)
$Python = 'python.exe'
$Worker = 'sample path\worker.py'
$Run = 'temporary run'
$start = [DateTime]::UtcNow.AddSeconds(-8)
$began = ([DateTimeOffset]$start).ToUnixTimeSeconds()
function Test-Fixture([scriptblock]$Mutation) {
    $stamp = @{ id='f'*32; engine='0.1.100'; route='daily'; pid=12; ticks=$start.Ticks.ToString(); instance='a'*32 }
    $route = @{ port=8095; model='sample'; context=1048576 }
    $listener = @{ OwningProcess=12; LocalPort=8095; LocalAddress='127.0.0.1' }
    $proc = @{ ProcessId=12; CreationDate=$start; ExecutablePath=$Python
        CommandLine='python.exe -I -B -X utf8 -u "sample path\worker.py" serve daily 0.1.100 "temporary run"' }
    $ready = @{ pid=12; bound_host='127.0.0.1'; bound_port=8095; api_url='http://127.0.0.1:8095'
        model_id='sample'; api_state='ready'; instance_id=$stamp.instance; created_at=$began+5 }
    $cfg = @{ model_name='sample'; host='127.0.0.1'; port=8095; offline=$true; args=@('--max-context','1048576') }
    $status = @{ service='strata'; model='sample'; loaded=$true; started=$began
        context=@{max_positions=1048576}; activity=@{in_flight=0} }
    if ($Mutation) { . $Mutation }
    Assert-StrataIdentity $stamp $route $ready $cfg $listener $proc $status $Python $Worker $Run
}
Test-Fixture
foreach ($change in @(
    { $proc.CreationDate=$start.AddSeconds(1) },
    { $proc.CommandLine=$proc.CommandLine.Replace('worker.py','codex.py') },
    { $proc.CommandLine += ' extra' },
    { $proc.ExecutablePath='other.exe' },
    { $listener.OwningProcess=55 },
    { $listener.LocalAddress='localhost' },
    { $ready.instance_id='b'*32 },
    { $ready.api_state='loading' },
    { $cfg.offline=$false },
    { $cfg.args=@('--ctx','1048576') },
    { $status.model='codex' },
    { $status.context.max_positions=65536 },
    { $status.loaded=$false },
    { $status.activity.in_flight=1 },
    { $status.activity.in_flight='0' },
    { $status.activity=@{} }
)) {
    $refused=$false
    try { Test-Fixture $change } catch { $refused=$true }
    if (!$refused) { throw "Accepted changed evidence $change" }
}
Assert-FreeGpuSlots @(8000,18120)
foreach ($port in @($GpuModelPorts + @(8189,8080))) {
    $refused=$false
    try { Assert-FreeGpuSlots @($port) } catch { $refused=$true }
    if (!$refused) { throw "Accepted occupied GPU slot $port" }
}
Write-Output 'Verified ownership and exclusion'

# Extract only the predicates. Never execute the service manager from the test.
$manager = Join-Path $PSScriptRoot '../../runtime/strata/manage.ps1'
$syntax = [Management.Automation.Language.Parser]::ParseFile($manager,[ref]$null,[ref]$null)
foreach ($name in 'Test-CompletedStop','Assert-AbandonedStart') {
    $fn = $syntax.Find({ param($a)
        $a -is [Management.Automation.Language.FunctionDefinitionAst] -and $a.Name -eq $name
    }, $false)
    if (!$fn) { throw "Missing $name" }
    . ([scriptblock]::Create($fn.Extent.Text))
}
function Get-ListeningPorts { return $listeners }
function Get-CimInstance($ClassName,$Filter,$ErrorAction) {
    if ($Filter -like 'Name=*') { return $pythonProcesses }
    if ($running) { return @{ ProcessId=12 } }
}
function Read-StrataFile($File) { return @{id=$observed} }
$store = Join-Path ([IO.Path]::GetTempPath()) ([guid]::NewGuid().ToString('N'))
$record = Join-Path $store 'current.json'
$catalog = @{ daily=@{port=8095} }
$proof = @{ id='b'*32; pid=12; route='daily'; instance='c'*32; controller=11; worker=12 }
$observed = $proof.id
$dir = Join-Path $store $proof.id
$running = $false
$listeners = @()
$pythonProcesses = @()
[void][IO.Directory]::CreateDirectory($dir)
try {
    if (Test-CompletedStop $proof) { throw 'Missing stop signal accepted.' }
    [IO.File]::WriteAllText((Join-Path $dir 'stop'), '')
    if (!(Test-CompletedStop $proof)) { throw 'Late exit not recognized.' }
    Assert-AbandonedStart $proof
    foreach ($scenario in 'port','pid','worker','ready') {
        $running = $scenario -eq 'pid'
        $listeners = if ($scenario -eq 'port') { @(8095) }
        $pythonProcesses = if ($scenario -eq 'worker') { @(@{ ProcessId=12; CommandLine=$proof.id }) }
        if ($scenario -eq 'ready') { [IO.File]::WriteAllText((Join-Path $dir 'ready.json'), '{}') }
        if ($scenario -ne 'worker' -and (Test-CompletedStop $proof)) { throw "Unsafe stop cleanup for $scenario" }
        $blocked=$false
        try { Assert-AbandonedStart $proof } catch { $blocked=$true }
        if (!$blocked) { throw "Unsafe startup cleanup for $scenario" }
    }
} finally {
    [IO.File]::Delete((Join-Path $dir 'stop'))
    [IO.File]::Delete((Join-Path $dir 'ready.json'))
    [IO.Directory]::Delete($dir)
    [IO.Directory]::Delete($store)
}
