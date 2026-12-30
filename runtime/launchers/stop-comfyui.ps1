#Requires -Version 7.0
param([switch]$DryRun, [switch]$Force)
$ErrorActionPreference = 'Stop'

. "$PSScriptRoot\..\tavern-gemma4-rp\gpu-runtime.ps1"

function Assert-ComfyQueue([int]$Port) {
    $queue = Read-LocalJson $Port '/queue'
    if ($queue.queue_running -isnot [array] -or $queue.queue_pending -isnot [array]) {
        throw "Refusing invalid queue response on $Port"
    }
    if ($queue.queue_running.Count -or $queue.queue_pending.Count) {
        if (!$Force) { throw "Busy queue on $Port. Use -Force to stop active jobs." }
        Write-Warning "Force requested, jobs on $Port may be interrupted."
    }
}

$ports = @(8189)
$result = 0
$lock = Enter-GpuLauncher
try {
    foreach ($port in $ports) {
        $process = $null
        try {
            $target = Get-MossListener
            if (!$target) { Write-Host "No listener on $port"; continue }
            $process = Get-Process -Id $target.Id -ErrorAction Stop
            [void]$process.Handle
            if ($process.WaitForExit(0) -or $process.Path -ine $target.Exe -or
                [math]::Abs(($process.StartTime - $target.Created).TotalMilliseconds) -gt 1) {
                throw "Process identity changed on $port"
            }
            Assert-ComfyQueue $port
            $current = Get-MossListener
            if (!$current -or $current.Id -ne $target.Id -or $current.Created -ne $target.Created) {
                throw "Listener changed on $port"
            }
            Assert-ComfyQueue $port
            if ($process.WaitForExit(0)) { throw "Process exited during queue check on $port" }
            if ($DryRun) { Write-Host "DryRun verified PID=$($target.Id) and queue on $port"; continue }
            $process.Kill()
            if (!$process.WaitForExit(10000)) { throw "Process exit timed out on $port" }
            $watch = [Diagnostics.Stopwatch]::StartNew()
            while ($port -in (Get-ListeningPorts)) {
                if ($watch.Elapsed.TotalSeconds -ge 5) { throw "Port $port still in use" }
                Start-Sleep -Milliseconds 150
            }
            Write-Host "Stopped PID=$($target.Id), port $port released"
        } catch {
            [Console]::Error.WriteLine($_.Exception.Message)
            $result = 9
        } finally { if ($process) { $process.Dispose() } }
    }
} finally { Exit-GpuLauncher $lock }
exit $result
