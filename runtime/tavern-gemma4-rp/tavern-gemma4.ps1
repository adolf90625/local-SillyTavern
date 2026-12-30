#Requires -Version 7.0
[CmdletBinding()]
param(
    [ValidateSet('toggle', 'start', 'stop', 'restart', 'status')]
    [string]$Action = 'status',

    [ValidateSet('rp-fast', 'rp-long', 'baseline')]
    [string]$Profile = 'rp-fast',

    [switch]$CheckOnly,
    [switch]$DryRun,
    [switch]$SkipGuard,
    [switch]$Force
)

$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false)

# Resolve paths relative to script location (no hardcoded user profile)
$ScriptDir   = Split-Path -Parent $MyInvocation.MyCommand.Path
. "$ScriptDir\gpu-runtime.ps1"
$PolyRoot = Get-LocalSetting 'POLYSTRATA_ROOT'
$ModelPath = Join-Path (Get-LocalSetting 'LOCAL_MODELS_DIR') 'RPBizkit-Gemma4-v2-26B-A4B.Q8_0.gguf'
$GuardScript = $env:ST_GEMMA_GUARD_SCRIPT
if (!$GuardScript) {
    $SkipGuard = $true
    Write-Host 'Guard 未配置，使用 8097 直连。'
}
$ModelName   = 'rpbizkit-gemma4-v2-26b-a4b.q8_0'
$RpbPy       = Join-Path $PolyRoot '.venv\Scripts\python.exe'
$RpbServer   = Join-Path $PolyRoot 'serve\server.py'
$RpbEngine   = Join-Path $PolyRoot 'engine-poly\strata-poly.exe'
$RpbPort     = 8097
$GuardPort   = 18098
$StateFile   = Join-Path $StateDir 'active-state.json'

$ProfileMap = @{
    'rp-fast'  = @{
        Label  = 'rp-fast (72K + int8 KV + 1280MiB 预留 + VMM 池)'
        Config = Join-Path $StateDir 'gemma4-rp-fast.json'
    }
    'rp-long'  = @{
        Label  = 'rp-long (128K + int8 KV + 1280MiB 预留 + VMM 池)'
        Config = Join-Path $StateDir 'gemma4-rp-long.json'
    }
    'baseline' = @{
        Label  = 'baseline (原 256K 基线配置，只读不改动)'
        Config = if ($env:GEMMA_BASELINE_CONFIG) { $env:GEMMA_BASELINE_CONFIG } else { Join-Path $StateDir 'gemma4-baseline.json' }
    }
}

function Write-Info([string]$Msg) { Write-Host "[Gemma4-RP] $Msg" }
function Write-Ok([string]$Msg)   { Write-Host "[OK] $Msg" -ForegroundColor Green }
function Write-Warn([string]$Msg) { Write-Host "[WARN] $Msg" -ForegroundColor Yellow }

function Get-SystemCommitGB {
    try {
        $os = Get-CimInstance Win32_OperatingSystem -ErrorAction Stop
        $totalVirtual = [double]$os.TotalVirtualMemorySize
        $freeVirtual  = [double]$os.FreeVirtualMemory
        $commitKB     = $totalVirtual - $freeVirtual
        return [math]::Round($commitKB / 1048576.0, 1)
    } catch { return $null }
}

function Get-ArgValue([string[]]$ArgList, [string]$Flag) {
    for ($i = 0; $i -lt $ArgList.Count; $i++) {
        if ($ArgList[$i] -eq $Flag -and ($i + 1) -lt $ArgList.Count) { return $ArgList[$i + 1] }
    }
    return $null
}

function Get-BasePython {
    $cfg = Join-Path $PolyRoot '.venv\pyvenv.cfg'
    foreach ($line in [IO.File]::ReadAllLines($cfg)) {
        if ($line -match '^\s*executable\s*=\s*(.+?)\s*$') { return $Matches[1] }
        if ($line -match '^\s*home\s*=\s*(.+?)\s*$') { $baseDir = $Matches[1] }
    }
    if ($baseDir) { return Join-Path $baseDir 'python.exe' }
    throw '无法确认 PolyStrata venv 基础解释器。'
}

function Get-EnginePattern([string]$Config) {
    # Match the whole managed command, including quoted flags and the
    # resolved config. Reject a second --config or --port.
    $exe = '(?:' + [regex]::Escape($RpbPy) + '|' + [regex]::Escape((Get-BasePython)) + ')'
    '^\s*"?' + $exe + '"?\s+"?' + [regex]::Escape($RpbServer) +
        '"?\s+"?--engine"?\s+"?strata"?\s+"?--config"?\s+"?' + [regex]::Escape($Config) +
        '"?\s+"?--port"?\s+"?8097"?\s*$'
}

function Get-Running8097Info {
    $listener = Get-LoopbackOwner $RpbPort
    if (!$listener) { return }
    $front = Get-CimInstance Win32_Process -Filter "ProcessId=$($listener.OwningProcess)" -ErrorAction Stop
    foreach ($name in $ProfileMap.Keys) {
        $config = $ProfileMap[$name].Config
        $required = Get-EnginePattern $config
        if ($front.CommandLine -notmatch $required) { continue }
        $launcher = $null
        $exe = $RpbPy
        if ($front.ExecutablePath -ine $RpbPy) {
            $exe = Get-BasePython
            $launcher = Get-CimInstance Win32_Process -Filter "ProcessId=$($front.ParentProcessId)" -ErrorAction Stop
            Assert-TaskProcess $launcher $RpbPy @($required)
            if ($launcher.CreationDate -gt $front.CreationDate) { throw 'venv 启动器身份异常。' }
        }
        Assert-TaskProcess $front $exe @($required)
        return [pscustomobject]@{
            Pid = $front.ProcessId; Process = $front; Exe = $exe; Launcher = $launcher
            Profile = $name; Config = $config; Required = $required
            Created = $front.CreationDate.ToUniversalTime().Ticks.ToString()
        }
    }
    throw "拒绝接管 :8097，PID $($listener.OwningProcess) 的命令或配置不属于三个受管档位。"
}

function Assert-SameEngine($Expected) {
    $current = Get-Running8097Info
    if (!$current -or $current.Pid -ne $Expected.Pid -or $current.Created -ne $Expected.Created -or
        $current.Process.CommandLine -cne $Expected.Process.CommandLine -or $current.Exe -ine $Expected.Exe) {
        throw ':8097 进程身份已变化，已取消操作。'
    }
}

function Get-EngineStatus {
    $s = Read-LocalJson $RpbPort '/v1/status' 2000
    $count = $s.activity.in_flight
    if ($s.service -cne 'strata' -or $s.loaded -isnot [bool] -or !$s.loaded -or $s.model -cne $ModelName -or
        ($count -isnot [int] -and $count -isnot [long]) -or $count -lt 0) {
        throw '无法核实 :8097 的模型、加载状态或在途请求数。'
    }
    return $s
}

function Validate-ProfileConfig([string]$ProfileName) {
    $cfgPath = $ProfileMap[$ProfileName].Config
    if (!(Test-Path -LiteralPath $cfgPath -PathType Leaf)) {
        throw "配置文件不存在: $cfgPath"
    }
    $cfg = Get-Content -LiteralPath $cfgPath -Raw -Encoding UTF8 | ConvertFrom-Json
    $mustExist = @(
        @{ Label = 'PolyStrata Python'; Path = $RpbPy },
        @{ Label = 'PolyStrata server.py'; Path = $RpbServer },
        @{ Label = 'strata-poly.exe'; Path = $cfg.exe },
        @{ Label = 'GGUF 模型'; Path = (Get-ArgValue $cfg.args '--model') },
        @{ Label = 'MTP Draft 模型'; Path = (Get-ArgValue $cfg.args '--draft-model') },
        @{ Label = 'Expert Profile'; Path = (Get-ArgValue $cfg.args '--expert-profile') },
        @{ Label = 'Tokenizer 目录'; Path = $cfg.tokenizer }
    )
    foreach ($item in $mustExist) {
        $kind = if ($item.Label -eq 'Tokenizer 目录') { 'Container' } else { 'Leaf' }
        if ([string]::IsNullOrWhiteSpace($item.Path) -or !(Test-Path -LiteralPath $item.Path -PathType $kind)) {
            throw "缺少必要资产 [$($item.Label)]: $($item.Path)"
        }
        if ($kind -eq 'Leaf' -and !(Get-Item -LiteralPath $item.Path).Length) {
            throw "必要资产为空文件 [$($item.Label)] $($item.Path)"
        }
    }
    foreach ($dir in @($cfg.cwd) + @($cfg.lib_dirs)) {
        if (!$dir -or !(Test-Path -LiteralPath $dir -PathType Container)) { throw "缺少引擎工作目录或依赖目录 $dir" }
    }
    foreach ($flag in '--model','--max-context','--draft-model','--expert-profile') {
        if (@($cfg.args | Where-Object { $_ -eq $flag }).Count -ne 1) { throw "配置参数缺失或重复 $flag" }
    }
    $limits = @{ 'rp-fast' = 73728; 'rp-long' = 131072; 'baseline' = 262144 }
    if ((Get-ArgValue $cfg.args '--max-context') -ne [string]$limits[$ProfileName]) {
        throw "配置上下文与 $ProfileName 档位不符。"
    }
    if ($cfg.exe -ine $RpbEngine -or (Get-ArgValue $cfg.args '--model') -ine $ModelPath) {
        throw '配置的引擎或 GGUF 路径不属于受管资产。'
    }
    $basePython = Get-BasePython
    $baseItem = Get-Item -LiteralPath $basePython -ErrorAction Stop
    if ($baseItem.PSIsContainer) { throw 'Python 基础解释器路径无效。' }
    if ($ProfileName -ne 'baseline' -and (
        (Get-ArgValue $cfg.args '--vram-reserve-mib') -ne '1280' -or '--vram-pool' -notin $cfg.args -or
        (Get-ArgValue $cfg.args '--kv') -ne 'int8')) { throw '请核对 KV、显存预留与显存池参数。' }
    if (!$SkipGuard -and !(Test-Path -LiteralPath $GuardScript -PathType Leaf)) {
        throw "缺少守护脚本: $GuardScript"
    }
    if ($cfg.port -ne $RpbPort) { throw "配置端口应为 $RpbPort，当前为 $($cfg.port)" }
    if ($cfg.model_name -cne $ModelName) {
        throw "model_name 不匹配守护要求: $($cfg.model_name)"
    }
    return [pscustomobject]@{ Path = $cfgPath; Data = $cfg }
}

function Test-PreStartClear([switch]$Replacing) {
    $ports = Get-ListeningPorts
    if (8189 -in $ports) { throw 'MOSS :8189 正在运行，请先关闭 MOSS 以免显存冲突。' }
    foreach ($p in $GpuModelPorts) {
        if ($p -eq $RpbPort -and $Replacing) { continue }
        if ($p -in $ports) { throw "拒绝启动，端口 $p 正被其他本地模型占用。" }
    }
    $vram = Get-VramMiB
    if (!$Replacing -and $vram.Used -gt 4096) { throw "显存已用 $($vram.Used) MiB，超过 4096 MiB 安全阈值。" }
    return $vram
}

function Get-LogTelemetry([string]$LogPath) {
    $out = [ordered]@{ Experts = '未知'; Pinned = '未知'; Pool = '未启用'; Context = '未知'; ConvCache = '未知' }
    if (!$LogPath -or !(Test-Path -LiteralPath $LogPath -PathType Leaf)) { return $out }
    $lines = Get-Content -LiteralPath $LogPath -Tail 80 -Encoding UTF8 -ErrorAction SilentlyContinue
    foreach ($ln in $lines) {
        if ($ln -match 'loaded in ([0-9.]+) s; (\d+) of (\d+) routed experts in VRAM \(([0-9.]+) GiB\)') {
            $pct = [math]::Round(100.0 * [int]$Matches[2] / [int]$Matches[3], 1)
            $out.Experts = "$($Matches[2])/$($Matches[3]) ($pct%, $($Matches[4]) GiB, 加载 $($Matches[1])s)"
        }
        if ($ln -match 'the (\d+) experts outside VRAM in ([0-9.]+) GiB of pinned memory') {
            $out.Pinned = "$($Matches[1]) 专家常驻 $($Matches[2]) GiB Pinned RAM (0 SSD)"
        }
        if ($ln -match 'VRAM pool: (\d+) MiB claimed.*margin left outside it (\d+) MiB') {
            $out.Pool = "$($Matches[1]) MiB VMM 池 (外留 $($Matches[2]) MiB 安全垫)"
        }
        if ($ln -match 'ready for requests \(context (\d+)\)') {
            $out.Context = "$($Matches[1]) tokens"
        }
        if ($ln -match 'conversation cache sized from the free RAM: (\d+) MiB for up to (\d+)') {
            $out.ConvCache = "$($Matches[1]) MiB (最多停放 $($Matches[2]) 段会话)"
        }
    }
    return $out
}

function Show-Status {
    $r = Get-Running8097Info
    try { $vram = Get-VramMiB } catch { Write-Warn $_.Exception.Message; $vram = $null }
    $commit = Get-SystemCommitGB
    $gh = Get-VerifiedGuardHealth -RequireReady
    $guardState = if ($gh) { "READY (state=$($gh.state), busy=$($gh.busy))" } else { 'OFFLINE' }

    Write-Host ''
    Write-Host '================ 酒馆 Gemma 4 专用遥测 ================' -ForegroundColor Cyan
    if ($r) {
        $status = Get-EngineStatus
        $loaded = $status.loaded
        $inFlight = $status.activity.in_flight
        Write-Host ("  :8097 引擎   : ONLINE (PID {0}, 档位={1}, loaded={2}, in_flight={3})" -f $r.Pid, $r.Profile, $loaded, $inFlight)
        Write-Host ("  生效配置     : {0}" -f $r.Config)
        if ($r.Config -and (Test-Path -LiteralPath $r.Config)) {
            $cfgObj = Get-Content -LiteralPath $r.Config -Raw -Encoding UTF8 | ConvertFrom-Json
            $tel = Get-LogTelemetry $cfgObj.log
            Write-Host ("  上下文 / KV  : {0} / kv={1} / 视觉=未挂载(0 MiB)" -f $tel.Context, (Get-ArgValue $cfgObj.args '--kv'))
            Write-Host ("  显存池       : {0}" -f $tel.Pool)
            Write-Host ("  VRAM 专家    : {0}" -f $tel.Experts)
            Write-Host ("  RAM 常驻     : {0}" -f $tel.Pinned)
            Write-Host ("  前缀缓存     : {0}" -f $tel.ConvCache)
        }
    } else {
        Write-Host '  :8097 引擎   : OFFLINE'
    }
    Write-Host ("  :18098 守护  : {0}" -f $guardState)
    if ($vram) {
        Write-Host ("  4090 显存    : 已用 {0} MiB / 可用 {1} MiB / 总计 {2} MiB" -f $vram.Used, $vram.Free, $vram.Total)
    }
    if ($null -ne $commit) {
        Write-Host ("  系统内存提交 : {0} GiB" -f $commit)
    }
    Write-Host '=======================================================' -ForegroundColor Cyan
}

function Read-SuiteState {
    if (Test-Path -LiteralPath $StateFile -PathType Leaf) {
        Get-Content -Raw -LiteralPath $StateFile -Encoding UTF8 | ConvertFrom-Json
    }
}
function Test-SuiteGuard($Record, $Health, $Engine) {
    if (!$Health -or $Record.guardStartedBySuite -isnot [bool] -or !$Record.guardStartedBySuite -or
        $Record.guardInstanceId -cne $Health.instanceId) { return $false }
    return (!$Engine -or ($Record.pid -eq $Engine.Pid -and $Record.processUtcTicks -ceq $Engine.Created -and
        $Record.configPath -ieq $Engine.Config -and $Record.profile -eq $Engine.Profile))
}

# Use the existing controller's verified binding and instance-specific signal.
# Never do a blind 'Stop' after checking an instance ID (a replacement could race us).
function Open-SuiteGuard {
    . $GuardScript Status | Out-Null
    $binding = Get-GuardBinding
    if ($binding) { return } # an independently launched Guard won the race
    if (Get-NetTCPConnection -ErrorAction Stop | Where-Object { $_.LocalPort -eq 18098 -and $_.State -in 'Bound','Listen','Established' }) {
        throw '18098 正被占用，未启动守护。'
    }
    Start-GuardChild
}
function Close-SuiteGuard([string]$ExpectedInstance) {
    . $GuardScript Status | Out-Null
    $binding = Get-GuardBinding
    if (!$binding) { return }
    if (!$ExpectedInstance -or $binding.instanceId -cne $ExpectedInstance) { throw '守护实例已变化，拒绝停止。' }
    Stop-GuardChild $binding
    Write-Info '已停止本套件启动的 :18098 守护。'
}
function Wait-ReadyGuard {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    do {
        try {
            $gh = Get-VerifiedGuardHealth -RequireReady
            if ($gh) { return $gh }
            $reason = '端口未监听'
        } catch { $reason = $_.Exception.Message }
        Start-Sleep -Milliseconds 400
    } while ($watch.Elapsed.TotalSeconds -lt 7)
    throw "守护未就绪，$reason"
}

function Get-StopHealth {
    $guardHealth = $null
    try {
        $guardHealth = Get-VerifiedGuardHealth -RequireIdle
        if ((Get-EngineStatus).activity.in_flight -ne 0) { throw ':8097 正在推理。' }
        return $guardHealth
    } catch {
        if (!$Force) { throw "无法确认空闲，已保留服务。$($_.Exception.Message) 确需中断请显式指定 -Force。" }
        Write-Warn "已指定 -Force，可能中断请求。$($_.Exception.Message)"
        # Failed health must never confer authority to stop a Guard.
        return $guardHealth
    }
}

function Wait-VramRelease($Before) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $last = $null
    $stable = 0
    try {
        do {
            Start-Sleep -Milliseconds 450
            $reading = Get-VramMiB
            if ($last -and [math]::Abs($last.Used - $reading.Used) -le 128) { $stable++ } else { $stable = 0 }
            $last = $reading
            if ($stable -ge 2 -and ($reading.Used -le 4096 -or ($Before -and $Before.Used - $reading.Used -ge 1024))) {
                $delta = if ($Before) { "，已用显存净减少 $($Before.Used - $reading.Used) MiB" } else { '' }
                Write-Ok "GPU 0 显存已稳定$delta，当前已用 $($reading.Used) MiB，可用 $($reading.Free) MiB。"
                return
            }
        } while ($watch.Elapsed.TotalSeconds -lt 12)
        Write-Warn "等待显存回收超时，当前已用 $($reading.Used) MiB，可用 $($reading.Free) MiB。"
    } catch { Write-Warn "进程已退出，显存回收未确认。$($_.Exception.Message)" }
}

function Complete-ChildShutdown($Observed, $Executable, $Required) {
    if (!$Observed) { return }
    # The engine job and the venv parent normally exit on their own.
    for ($i = 0; $i -lt 12; $i++) {
        $p = Get-CimInstance Win32_Process -Filter "ProcessId=$($Observed.ProcessId)" -ErrorAction Stop
        if (!$p -or $p.CreationDate -ne $Observed.CreationDate) { return }
        Start-Sleep -Milliseconds 150
    }
    Stop-VerifiedProcess $Observed $Executable $Required
}

function Invoke-StopEngine($Engine) {
    $record = Read-SuiteState
    if (!$Engine) {
        Write-Info ':8097 未在运行。'
        if (!$SkipGuard -and $record.guardStartedBySuite) {
            $gh = Get-VerifiedGuardHealth
            if (Test-SuiteGuard $record $gh $null) {
                if (!$Force -and ($gh.busy -or $gh.proxyBusy -or $gh.draining -or $gh.state -ne 'engine-offline')) {
                    throw '无法确认残留守护已空闲，已保留。'
                }
                if (!$DryRun) { Close-SuiteGuard $gh.instanceId }
            }
        }
        if (!$DryRun -and !$SkipGuard -and $record) { Remove-Item -LiteralPath $StateFile }
        return
    }
    $front = $Engine.Process
    $childArgs = @('(?:^|\s)"?--serve"?(?=\s|$)',
        ('(?:^|\s)"?--model"?\s+"?' + [regex]::Escape($ModelPath) + '"?(?=\s|$)'))
    $children = @(Get-CimInstance Win32_Process -Filter "ParentProcessId=$($front.ProcessId) AND Name='strata-poly.exe'" -ErrorAction Stop)
    foreach ($child in $children) {
        if ($child.CreationDate -lt $front.CreationDate) { throw '引擎子进程创建时间不符。' }
        Assert-TaskProcess $child $RpbEngine $childArgs
    }
    $gh = Get-StopHealth
    $owned = Test-SuiteGuard $record $gh $Engine
    Assert-SameEngine $Engine
    Write-Info "已核实 :8097 (PID $($Engine.Pid), $($Engine.Profile))。"
    if ($DryRun) { Write-Info "[DryRun] 计划停止引擎，停止套件守护=$($owned -and !$SkipGuard)。"; return }
    try { $before = Get-VramMiB } catch { $before = $null; Write-Warn $_.Exception.Message }
    if ($SkipGuard) { Write-Info '已指定 -SkipGuard，不操作守护。' }
    elseif ($owned) { Close-SuiteGuard $gh.instanceId }
    elseif ($gh) { Write-Info '保留独立启动的守护。' }
    Assert-SameEngine $Engine
    $null = Get-StopHealth
    Stop-VerifiedProcess $front $Engine.Exe @($Engine.Required)
    foreach ($child in $children) { Complete-ChildShutdown $child $RpbEngine $childArgs }
    Complete-ChildShutdown $Engine.Launcher $RpbPy @($Engine.Required)
    $watch = [Diagnostics.Stopwatch]::StartNew()
    while ($RpbPort -in (Get-ListeningPorts)) {
        if ($watch.Elapsed.TotalSeconds -gt 5) { throw ':8097 仍被占用，未操作新实例。' }
        Start-Sleep -Milliseconds 150
    }
    if ($record) { Remove-Item -LiteralPath $StateFile }
    Write-Ok '受管引擎进程树已退出，:8097 已释放。'
    Wait-VramRelease $before
}

function Wait-StartedEngine($Child, $Validated) {
    $watch = [Diagnostics.Stopwatch]::StartNew()
    $reason = '等待监听'
    while ($watch.Elapsed.TotalSeconds -lt 45) {
        if ($Child.WaitForExit(450)) { throw "本次启动的 Python 已退出 ($($Child.ExitCode))。" }
        $running = Get-Running8097Info
        if (!$running) { continue }
        $rootId = if ($running.Launcher) { $running.Launcher.ProcessId } else { $running.Pid }
        if ($rootId -ne $Child.Id -or $Child.WaitForExit(0) -or $running.Config -ine $Validated.Path) {
            throw ':8097 并非本次创建的实例，拒绝接管。'
        }
        try { $null = Get-EngineStatus } catch { $reason = $_.Exception.Message; continue }
        Assert-SameEngine $running
        return $running
    }
    throw "45 秒内引擎未就绪 ($reason)，请查看 $($Validated.Data.log)。"
}

function Invoke-StartEngine($Validated, $Running) {
    $record = Read-SuiteState
    $child = $null
    $verified = $false
    $createdGuard = $null
    $committed = $false
    try {
        if (!$Running) {
            $vram = Test-PreStartClear
            Write-Info "启动 $($ProfileMap[$Profile].Label)，启动前显存已用 $($vram.Used) MiB。"
            Set-LocalComfyBlock
            # Launch Python directly. A short-lived wscript PID cannot establish ownership.
            $command = '"{0}" "{1}" --engine strata --config "{2}" --port {3}' -f $RpbPy, $RpbServer, $Validated.Path, $RpbPort
            $startup = New-CimInstance -ClassName Win32_ProcessStartup -ClientOnly -Property @{ ShowWindow = [uint16]0 }
            $since = [datetime]::UtcNow.AddMilliseconds(-1)
            $result = Invoke-CimMethod -ClassName Win32_Process -MethodName Create -Arguments @{
                CommandLine = $command; CurrentDirectory = $PolyRoot; ProcessStartupInformation = $startup
            } -ErrorAction Stop
            if ($null -eq $result.ReturnValue -or $result.ReturnValue -ne 0 -or !$result.ProcessId) {
                throw "Win32_Process.Create 失败 (ReturnValue=$($result.ReturnValue))。"
            }
            $createdBy = [datetime]::UtcNow.AddMilliseconds(1)
            $child = Get-Process -Id $result.ProcessId -ErrorAction Stop
            [void]$child.Handle
            $started = $child.StartTime.ToUniversalTime()
            if ($child.WaitForExit(0) -or $child.Path -ine $RpbPy -or $started -lt $since -or $started -gt $createdBy) {
                throw '本次 Python 启动进程身份不符。'
            }
            # Created PID + image + creation interval + pinned handle are known
            # even if the subsequent WMI or HTTP probe itself fails.
            $verified = $true
            $root = Get-CimInstance Win32_Process -Filter "ProcessId=$($child.Id)" -ErrorAction Stop
            Assert-TaskProcess $root $RpbPy @((Get-EnginePattern $Validated.Path))
            if ($child.WaitForExit(0) -or [math]::Abs(($child.StartTime - $root.CreationDate).TotalMilliseconds) -gt 1) {
                throw '本次 Python 进程已变化。'
            }
            $Running = Wait-StartedEngine $child $Validated
        }
        $null = Get-EngineStatus
        $gh = $null
        if (!$SkipGuard) {
            if (!(Get-LoopbackOwner $GuardPort)) { $createdGuard = Open-SuiteGuard }
            $gh = Wait-ReadyGuard
            if ($createdGuard -and $createdGuard.instanceId -cne $gh.instanceId) { throw '本轮守护已被替换。' }
        }
        Assert-SameEngine $Running
        $null = Get-EngineStatus
        if ($SkipGuard -and !$child -and $record.guardInstanceId -cmatch '^[a-f0-9]{32}$') {
            # Rechecking an existing engine with -SkipGuard must not lose an
            # earlier ownership record. Stop will still compare the live ID.
            $gh = [pscustomobject]@{ instanceId = $record.guardInstanceId }
        }
        $owned = [bool]$createdGuard -or (Test-SuiteGuard $record $gh $Running)
        $snapshot = [ordered]@{
            pid = $Running.Pid
            processUtcTicks = $Running.Created
            configPath = $Running.Config
            profile = $Running.Profile
            guardStartedBySuite = $owned
            guardInstanceId = $gh.instanceId
            startedAt = $Running.Process.CreationDate.ToUniversalTime().ToString('o')
        }
        Write-TaskText $StateFile ($snapshot | ConvertTo-Json)
        $committed = $true
        Write-Ok "PolyStrata :8097 已就绪，档位 $($Running.Profile)，PID $($Running.Pid)。"
        if ($SkipGuard) { Write-Info '已指定 -SkipGuard，未操作守护。' }
        else { Write-Ok ":18098 已就绪，套件启动=$owned。" }
    } finally {
        try {
            if (!$committed -and $createdGuard) { Close-SuiteGuard $createdGuard.instanceId }
        } finally {
            if ($child) {
                try {
                    if (!$committed -and $verified -and !$child.WaitForExit(0)) {
                        # Pinned launch handle, never the current port owner. Includes venv and engine children.
                        $child.Kill($true)
                        if (!$child.WaitForExit(10000)) { throw '本次 Python 进程未确认退出。' }
                        Write-Warn '本次启动失败，已回收新建的 Python 进程树。'
                    }
                } finally { $child.Dispose() }
            }
        }
    }
}

if ($CheckOnly) {
    foreach ($name in 'rp-fast','rp-long','baseline') {
        if ($name -eq 'baseline' -and !$env:GEMMA_BASELINE_CONFIG -and !(Test-Path -LiteralPath $ProfileMap[$name].Config)) {
            Write-Info '可选的 256K 基线配置未安装。'
            continue
        }
        $v = Validate-ProfileConfig $name
        Write-Ok "配置校验通过 [$name] (max-context=$(Get-ArgValue $v.Data.args '--max-context'))。"
    }
    $running = Get-Running8097Info
    if (!$running) { Show-EccWarning; $null = Test-PreStartClear }
    Show-Status
    return
}
if ($Action -eq 'status') { Show-Status; return }

$lock = Enter-GpuLauncher
$reconcile = $false
try {
    $running = Get-Running8097Info
    if ($Action -eq 'toggle') { $Action = if ($running) { 'stop' } else { 'start' } }
    if ($Action -in 'start','restart') {
        $validated = Validate-ProfileConfig $Profile
        Show-EccWarning
        if ($running -and $Action -eq 'start') {
            if ($running.Profile -ne $Profile) { throw "当前档位 $($running.Profile)，请使用 restart 切换。" }
            $null = Get-EngineStatus
            if (!$SkipGuard) { $null = Get-VerifiedGuardHealth -RequireReady }
        } else {
            $null = Test-PreStartClear -Replacing:([bool]$running)
            if (!$running -and !$SkipGuard) {
                $gh = Get-VerifiedGuardHealth
                if ($gh -and ($gh.draining -or $gh.proxyBusy -or $gh.state -notin 'online','engine-offline','unloaded')) {
                    throw "外部守护暂时不可用 ($($gh.state))。"
                }
            }
        }
        Write-Ok "档位配置与端口检查通过 [$Profile]，上下文 $(Get-ArgValue $validated.Data.args '--max-context')。"
    }
    if ($Action -in 'restart','stop') {
        if (!$DryRun) { $reconcile = $true }
        Invoke-StopEngine $running
        $running = $null
    }
    if ($DryRun) { Write-Info "[DryRun] $Action $Profile，未启动或停止任何服务，未写入状态。"; return }
    if ($Action -in 'start','restart') {
        $reconcile = $true
        Invoke-StartEngine $validated $running
    }
} finally {
    try { if ($reconcile) { Clear-LocalComfyBlock } }
    finally { Exit-GpuLauncher $lock }
}
