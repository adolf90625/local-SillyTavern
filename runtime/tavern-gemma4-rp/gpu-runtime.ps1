. "$PSScriptRoot\..\common.ps1"
# Only the launchers own this mutex. Never infer process ownership from a port.
$GpuModelPorts = @(8095, 8096, 8097, 8098, 8099)
$ComfyBlockFile = Join-Path $StateDir 'no-comfyui.flag'
$MossPython = $env:COMFY_PYTHON
$MossEntry = if ($env:COMFY_ENTRY) { $env:COMFY_ENTRY } elseif ($env:COMFY_ROOT) { Join-Path $env:COMFY_ROOT 'main.py' }

function Enter-GpuLauncher([ValidateRange(1,600)][int]$WaitSeconds = 300) {
    $lock = [Threading.Mutex]::new($false, 'Local\LocalTavernGpuLauncher')
    try {
        try { $held = $lock.WaitOne([TimeSpan]::FromSeconds($WaitSeconds)) }
        catch [Threading.AbandonedMutexException] {
            $held = $true
            Write-Warning '上一次启动器异常退出，正在重新检查端口和进程。'
        }
        if (!$held) { throw 'GPU 启动器仍在操作中，等待互斥锁超时，请稍后重试。' }
        return $lock
    } catch { $lock.Dispose(); throw }
}
function Exit-GpuLauncher($Lock) {
    try { $Lock.ReleaseMutex() } finally { $Lock.Dispose() }
}
function Get-ListeningPorts {
    [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port
}
function Get-LoopbackOwner([int]$Port) {
    # A missing port needs no WMI permissions. Never hide a failed ownership lookup.
    if ($Port -notin (Get-ListeningPorts)) { return }
    $rows = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq $Port)
    if ($rows.Count -ne 1 -or $rows[0].LocalAddress -ne '127.0.0.1' -or !$rows[0].OwningProcess) {
        throw "端口 $Port 监听异常或归属无法确认。"
    }
    $rows[0]
}
function Read-LocalJson([int]$Port, [string]$Path, [int]$TimeoutMs = 3000) {
    Add-Type -AssemblyName System.Net.Http
    $handler = [Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = [Net.Http.HttpClient]::new($handler)
    try {
        $client.Timeout = [TimeSpan]::FromMilliseconds($TimeoutMs)
        $client.MaxResponseContentBufferSize = 8388608
        $response = $client.GetAsync("http://127.0.0.1:$Port$Path").GetAwaiter().GetResult()
        try {
            if ([int]$response.StatusCode -ne 200) { throw "HTTP $([int]$response.StatusCode) on $Port$Path" }
            $raw = $response.Content.ReadAsStringAsync().GetAwaiter().GetResult()
            if ($raw -notmatch '^\s*\{') { throw "Expected JSON object on $Port$Path" }
            ConvertFrom-Json -InputObject $raw -ErrorAction Stop
        } finally { $response.Dispose() }
    } finally { $client.Dispose() }
}
function Get-VerifiedGuardHealth([switch]$RequireReady, [switch]$RequireIdle) {
    if (!(Get-LoopbackOwner 18098)) { return }
    $h = Read-LocalJson 18098 '/health'
    if ($h.stage -cne 'P3.5' -or $h.instanceId -isnot [string] -or $h.instanceId -cnotmatch '^[a-f0-9]{32}$' -or
        $h.full -isnot [bool] -or !$h.full -or $h.proxyOnline -isnot [bool] -or !$h.proxyOnline -or
        $h.ready -isnot [bool] -or $h.draining -isnot [bool] -or $h.busy -isnot [bool] -or $h.proxyBusy -isnot [bool]) {
        throw '无法核实 :18098 守护身份或状态。'
    }
    if (($RequireReady -or $RequireIdle) -and (!$h.ready -or $h.draining -or
        $h.model -cne 'rpbizkit-gemma4-v2-26b-a4b.q8_0' -or $h.state -notin 'online','busy' -or
        $h.loaded -isnot [bool] -or !$h.loaded -or ($h.inFlight -isnot [int] -and $h.inFlight -isnot [long]) -or $h.inFlight -lt 0)) {
        throw "守护未就绪 (state=$($h.state), model=$($h.model))。"
    }
    if ($RequireIdle -and ($h.busy -or $h.proxyBusy -or $h.inFlight -ne 0 -or $h.state -ne 'online')) {
        throw '守护仍有在途请求。'
    }
    return $h
}
function Get-MossListener {
    $listener = Get-LoopbackOwner 8189
    if (!$listener) { return }
    if (!$MossPython -or !$MossEntry) { throw 'Set COMFY_PYTHON and COMFY_ROOT before managing the listener.' }
    $owner = $listener.OwningProcess
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$owner" -ErrorAction Stop
    $pattern = '^\s*"?' + [regex]::Escape($MossPython) + '"?\s+(?:(?:-s|-X\s+utf8)\s+)*"?' +
        [regex]::Escape($MossEntry) + '"?\s+--listen\s+127\.0\.0\.1\s+--port\s+8189\s*$'
    if (!$p.CreationDate -or $p.ExecutablePath -ine $MossPython -or $p.CommandLine -notmatch $pattern) {
        throw "8189 不是已配置的 ComfyUI 实例，拒绝操作 (PID $owner)。"
    }
    [pscustomobject]@{ Id = $owner; Created = $p.CreationDate; Parent = $p.ParentProcessId; Exe = $MossPython }
}
function Invoke-GpuQuery([string]$Query) {
    $p = [Diagnostics.Process]::new()
    try {
        $p.StartInfo.FileName = (Get-Command nvidia-smi.exe -CommandType Application -ErrorAction Stop | Select-Object -First 1).Source
        $p.StartInfo.Arguments = "$Query --format=csv,noheader,nounits"
        $p.StartInfo.UseShellExecute = $false
        $p.StartInfo.CreateNoWindow = $true
        $p.StartInfo.RedirectStandardOutput = $true
        $p.StartInfo.RedirectStandardError = $true
        [void]$p.Start()
        $output = $p.StandardOutput.ReadToEndAsync()
        $errors = $p.StandardError.ReadToEndAsync()
        if (!$p.WaitForExit(2500)) { $p.Kill(); throw 'nvidia-smi 查询超时' }
        if ($p.ExitCode) { throw "nvidia-smi 失败 ($($p.ExitCode)) $($errors.Result)" }
        $output.Result.Trim() -split '\r?\n'
    } finally { $p.Dispose() }
}
function Show-EccWarning {
    try {
        $reading = @(Invoke-GpuQuery '--query-gpu=ecc.errors.uncorrected.volatile.total')[0]
        if ($reading -match '^\s*\d+\s*$' -and [long]$reading -gt 0) {
            Write-Host "[警告] GPU 本次驱动周期有 $reading 个不可纠正 ECC 错误，请检查显卡稳定性。" -ForegroundColor Yellow
        } elseif ($reading -notmatch '^\s*\d+\s*$') { Write-Warning "无法读取 ECC 计数 ($reading)。" }
    } catch { Write-Warning "无法读取 ECC 计数，继续检查。$($_.Exception.Message)" }
}
function Get-VramMiB {
    $line = @(Invoke-GpuQuery '--query-gpu=memory.used,memory.free,memory.total')[0]
    if ($line -notmatch '^\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*$') { throw "无法确认 GPU 0 显存 ($line)。" }
    [pscustomobject]@{ Used = [int]$Matches[1]; Free = [int]$Matches[2]; Total = [int]$Matches[3] }
}

# Never clear a marker created by another controller.
function Test-LocalComfyMarker {
    $text = [IO.File]::ReadAllText($ComfyBlockFile)
    return $text -match '^local-tavern gpu \d{4}-'
}
function Set-LocalComfyBlock {
    [void][IO.Directory]::CreateDirectory($StateDir)
    if (Test-Path -LiteralPath $ComfyBlockFile) { return }
    $stream = [IO.File]::Open($ComfyBlockFile, 'CreateNew', 'Write', 'None')
    try {
        $bytes = [Text.Encoding]::ASCII.GetBytes('local-tavern gpu ' + [datetime]::UtcNow.ToString('o'))
        $stream.Write($bytes, 0, $bytes.Length)
    } finally { $stream.Dispose() }
}
function Clear-LocalComfyBlock {
    if (!(Test-Path -LiteralPath $ComfyBlockFile) -or !(Test-LocalComfyMarker)) { return }
    $ports = Get-ListeningPorts
    if ($GpuModelPorts | Where-Object { $_ -in $ports }) { return }
    Remove-Item -LiteralPath $ComfyBlockFile -ErrorAction Stop
    Write-Host '已解除本地模型留下的 ComfyUI 自动启动限制。'
}
