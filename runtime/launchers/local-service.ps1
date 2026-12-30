#Requires -Version 7.0
[CmdletBinding()]
param([ValidateSet('open','stop','status')][string]$Mode='open',[switch]$NoOpen,[switch]$DryRun,[switch]$Force)
$ErrorActionPreference='Stop'
if ($DryRun) {
    if ($PSBoundParameters.ContainsKey('Mode') -and $Mode -ne 'stop') { throw '-DryRun 仅用于停止前检查。' }
    $Mode='stop'
}
$url='http://127.0.0.1:8000/'
. "$PSScriptRoot\..\common.ps1"
$node = Get-LocalNode
$TavernRoot = Get-LocalSetting 'ST_ROOT'
$brain = Join-Path $PSScriptRoot '..\mvu-cpu\manage.ps1'
$state = Join-Path $StateDir 'local-service.json'
$ProtectedRemotePorts = @(8095,8096,8097,8098,8099,8189,18098,18119,18120,18121)
if ($env:MVU_CPU_BACKEND_PORT) { $ProtectedRemotePorts += [int]$env:MVU_CPU_BACKEND_PORT }
if ($env:MVU_CPU_PORT) { $ProtectedRemotePorts += [int]$env:MVU_CPU_PORT }
function Get-TavernState {
    param([int]$ExpectedId, [string]$url = $script:url)
    $ErrorActionPreference = 'Stop'
    if (8000 -notin [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port) { return $null }
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq 8000)
    if ($listeners.Count -eq 0) { return $null }
    $owner = $listeners[0].OwningProcess
    foreach ($listener in $listeners) {
        if (!$owner -or $listener.OwningProcess -ne $owner -or $listener.LocalAddress -notin @('127.0.0.1','0.0.0.0','::')) {
            throw '8000 监听异常，不会接管。'
        }
    }
    if ($ExpectedId -and $owner -ne $ExpectedId) { throw '8000 已被其他进程占用，不会接管。' }
    try {
        $v=Invoke-RestMethod -Uri ($url+'version') -TimeoutSec 4 -NoProxy -MaximumRedirection 0
    } catch [System.Net.Http.HttpRequestException], [System.OperationCanceledException] {
        # The new listener may appear before the HTTP endpoint is ready.
        if ($ExpectedId) { return $null }
        throw
    }
    if($v.agent -notlike 'SillyTavern*' -or !$v.pkgVersion){throw '8000 不是可识别的 SillyTavern 服务。'}
    $proc=Get-Process -Id $owner -ErrorAction Stop
    try {
        return [pscustomobject]@{id=$proc.Id;started=$proc.StartTime.ToUniversalTime().Ticks.ToString();version=$v.pkgVersion}
    } finally { $proc.Dispose() }
}
function Test-LocalOwner($info) {
    if(!$info -or !(Test-Path -LiteralPath $state)){return $false}
    $record=Get-Content -Raw -LiteralPath $state -Encoding UTF8 | ConvertFrom-Json
    return ($record.id -eq $info.id -and $record.started -eq $info.started)
}
function Get-GuardStopHealth {
    Add-Type -AssemblyName System.Net.Http
    $handler = [System.Net.Http.HttpClientHandler]::new()
    $handler.UseProxy = $false
    $handler.AllowAutoRedirect = $false
    $client = [System.Net.Http.HttpClient]::new($handler)
    try {
        $client.Timeout = [TimeSpan]::FromSeconds(3)
        $client.MaxResponseContentBufferSize = 8192
        $raw = $client.GetStringAsync('http://127.0.0.1:18098/health').GetAwaiter().GetResult()
        $health = ConvertFrom-Json -InputObject $raw
        if ($health.stage -cne 'P3.5' -or $health.full -isnot [bool] -or !$health.full -or
            $health.proxyOnline -isnot [bool] -or !$health.proxyOnline -or
            $health.instanceId -isnot [string] -or $health.instanceId -cnotmatch '^[a-f0-9]{32}$' -or
            $health.proxyBusy -isnot [bool] -or $health.busy -isnot [bool] -or $health.draining -isnot [bool]) {
            throw 'invalid health'
        }
        return $health
    } catch { throw '无法核实 18098 守护状态，已保留酒馆。' }
    finally { $client.Dispose() }
}
function Get-TavernGuardListener($ProcessId) {
    # Query failure must not look like an idle service. Include connecting sockets.
    $connections = @(Get-NetTCPConnection -ErrorAction Stop)
    if ($connections | Where-Object { $_.OwningProcess -eq $ProcessId -and
        $_.State -in 'Established','SynSent' -and $_.RemotePort -in $ProtectedRemotePorts }) {
        throw '仍有本地生成连接，请等待完成后再关闭。'
    }
    $listeners = @($connections | Where-Object { $_.LocalPort -eq 18098 -and $_.State -eq 'Listen' })
    if (!$listeners.Count) { return 0 }
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1' -or !$listeners[0].OwningProcess) {
        throw '18098 监听异常，已保留酒馆。'
    }
    return $listeners[0].OwningProcess
}
function Get-TavernStopSnapshot($ProcessId) {
    $listener = Get-TavernGuardListener $ProcessId
    $instance = ''
    if ($listener) {
        $health = Get-GuardStopHealth
        if ($health.proxyBusy -or $health.busy -or $health.draining -or $health.state -eq 'unconfirmed') {
            throw '18098 守护正在生成、排空或状态尚未确认，已保留酒馆。'
        }
        $instance = $health.instanceId
    }
    # Direct browser clients can be busy even if ST has no outbound connection.
    $mvu = & $brain check-stop-mvu-cpu -Tavern
    return [pscustomobject]@{ Listener = $listener; Instance = $instance; Mvu = $mvu }
}
# A hidden Windows Node process has no reliable window-close signal. The private
# control pipe dispatches server-main.js's own SIGINT handler (stats + plugins).
# The per-launch secret is never part of the pipe name or an HTTP endpoint.
function Get-ShutdownImport([string]$Token) {
    $source = @'
import net from 'node:net';
import { channel } from 'node:diagnostics_channel';
const servers = new Set();
const pending = new Set();
channel('http.server.request.start').subscribe(({ request, response, server }) => {
    if (request.socket.localPort !== 8000) return;
    if (server) servers.add(server);
    if (request.method !== 'POST') return;
    pending.add(response);
    const done = () => pending.delete(response);
    response.once('finish', done);
    response.once('close', done);
});
const control = net.createServer(socket => {
    socket.on('error', () => socket.destroy());
    socket.setTimeout(2000, () => socket.destroy());
    let data = '';
    socket.on('data', chunk => {
        data += chunk;
        if (data.length > 48) return socket.destroy();
        if (!data.endsWith('\n')) return;
        const [key, action] = data.trim().split(':');
        if (key !== 'TOKEN' || !['check','stop','force'].includes(action)) return socket.destroy();
        if (!process.listenerCount('SIGINT')) return socket.end('unavailable\n');
        if (pending.size && action !== 'force') return socket.end('busy\n');
        if (action === 'check') return socket.end('idle\n');
        socket.end('closing\n');
        control.close();
        for (const server of servers) server.close();
        process.emit('SIGINT');
    });
});
control.listen('\\\\.\\pipe\\st-local-' + process.pid).unref();
'@
    $source = $source.Replace('TOKEN', $Token)
    return '--import=data:text/javascript;base64,' + [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($source))
}

function Send-TavernControl([int]$ProcessId, [string]$Token, [string]$Command) {
    if ($Token -cnotmatch '^[a-f0-9]{32}$') { throw '酒馆控制令牌无效。' }
    $client = [IO.Pipes.NamedPipeClientStream]::new('.', "st-local-$ProcessId", 'InOut', 'Asynchronous')
    try {
        $client.Connect(1500)
        $bytes = [Text.Encoding]::ASCII.GetBytes($Token + ':' + $Command + [char]10)
        $client.Write($bytes, 0, $bytes.Length)
        $reader = [IO.StreamReader]::new($client)
        try {
            $reply = $reader.ReadLineAsync()
            if (!$reply.Wait(2500)) { throw '等待酒馆退出控制响应超时。' }
            return $reply.Result
        } finally { $reader.Dispose() }
    } finally { $client.Dispose() }
}

function Wait-TavernHttps([int]$ProcessId) {
    if ($Force) { return }
    $wait = [Diagnostics.Stopwatch]::StartNew()
    $warned = $false
    do {
        $https = @(Get-NetTCPConnection -ErrorAction Stop | Where-Object {
            $_.OwningProcess -eq $ProcessId -and $_.LocalPort -ne 8000 -and
            $_.RemotePort -eq 443 -and $_.State -in 'Established','SynSent'
        })
        if (!$https.Count) { return }
        if (!$warned) {
            Write-Warning "酒馆 PID $ProcessId 有 $($https.Count) 条 HTTPS 连接，可能正在生成，也可能是空闲长连接。请确认回复已完成。"
            $warned = $true
        }
        if ($DryRun) { return }
        Start-Sleep -Milliseconds 350
    } while ($wait.Elapsed.TotalSeconds -lt 3)
    Write-Warning 'HTTPS 连接仍存在，继续核实酒馆中的活动请求。'
}

function Stop-TavernNode($Target, [string]$Token) {
    $sent = $false
    if ($Token) {
        $command = if ($Force) { 'force' } else { 'stop' }
        try {
            $reply = Send-TavernControl $Target.Id $Token $command
            if ($reply -eq 'busy') { throw '酒馆仍有活动 POST 请求，稍后重试。' }
            if ($reply -ne 'closing') { throw '酒馆未确认收到退出信号。' }
            $sent = $true
        } catch {
            if ($Target.WaitForExit(0)) { return }
            if (!$Force) { throw }
            Write-Warning $_.Exception.Message
        }
    } else {
        # Older launcher records predate the pipe. Never broadcast Ctrl+C.
        $sent = $Target.CloseMainWindow()
    }
    if ($Target.WaitForExit($(if ($sent) { 15000 } else { 1000 }))) { return }
    if (!$Force) { throw '未确认正常退出，进程已保留。确认可中断任务后可显式指定 -Force。' }
    if ($Target.SafeHandle.IsClosed -or $Target.WaitForExit(0)) { return }
    Write-Warning '正常退出未完成，-Force 将结束已核实的酒馆进程，可能丢失未保存统计。'
    $Target.Kill()
    if (!$Target.WaitForExit(5000)) { throw '酒馆进程未确认退出。' }
}

function Stop-OrphanPlanner($Parent) {
    # The parent handle is still pinned. Require a direct child created during
    # this exact Node lifetime and the CPU planner's listener AND command line.
    if (!$Parent.WaitForExit(0)) { throw '酒馆尚未退出。' }
    if (18119 -notin [Net.NetworkInformation.IPGlobalProperties]::GetIPGlobalProperties().GetActiveTcpListeners().Port) { return }
    $listeners = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq 18119)
    if (!$listeners.Count) { return }
    if ($listeners.Count -ne 1 -or $listeners[0].LocalAddress -ne '127.0.0.1') {
        Write-Warning '18119 监听归属不明确，已保留。'; return
    }
    $id = $listeners[0].OwningProcess
    $p = Get-CimInstance Win32_Process -Filter "ProcessId=$id" -ErrorAction Stop
    if (!$p) { return }
    $required = @('(?:^|\s)"?--port"?(?:=|\s+)"?18119"?(?=\s|$)',
        '(?:^|\s)"?--device"?(?:=|\s+)"?none"?(?=\s|$)',
        '(?:^|\s)"?--gpu-layers"?(?:=|\s+)"?0"?(?=\s|$)')
    if ($p.ParentProcessId -ne $Parent.Id -or !$p.CreationDate -or
        $p.CreationDate -lt $Parent.StartTime.AddMilliseconds(-1) -or $p.CreationDate -gt $Parent.ExitTime -or
        !$env:LLAMA_SERVER_BIN -or $p.ExecutablePath -ine $env:LLAMA_SERVER_BIN) {
        Write-Warning '18119 未确认属于刚关闭的酒馆，已保留。'; return
    }
    Assert-TaskProcess $p $p.ExecutablePath $required
    $again = @(Get-NetTCPConnection -State Listen -ErrorAction Stop | Where-Object LocalPort -eq 18119)
    if (!$again.Count) { return }
    if ($again.Count -ne 1 -or $again[0].OwningProcess -ne $id -or $again[0].LocalAddress -ne '127.0.0.1') {
        Write-Warning '18119 监听已变化，已保留。'; return
    }
    Stop-VerifiedProcess $p $p.ExecutablePath $required
    Write-Host "已回收酒馆遗留的 18119 CPU 规划器 PID $id。"
}

$info=Get-TavernState
if($Mode -eq 'stop'){
    if(!$info){
        $stamp = & $brain check-stop-mvu-cpu -Tavern
        if ($DryRun) { Write-Host '[DryRun] SillyTavern :8000 未监听，已检查酒馆管理的 MVU，未停止任何服务。'; return }
        if ($stamp) { & $brain stop-mvu-cpu -Tavern -ExpectedOwner $stamp }
        Write-Host 'SillyTavern 已关闭。';exit 0
    }
    if(!(Test-LocalOwner $info)){throw '此进程不是本启动器管理的服务，已保留。'}
    $target=Get-Process -Id $info.id
    try {
        $handle = $target.SafeHandle
        if ($handle.IsInvalid -or $target.WaitForExit(0) -or $target.ProcessName -ne 'node' -or
            $target.StartTime.ToUniversalTime().Ticks.ToString() -ne $info.started) { throw '进程已发生变化，已保留。' }
        $record = Get-Content -Raw -LiteralPath $state -Encoding UTF8 | ConvertFrom-Json
        if ($record.id -ne $target.Id -or $record.started -ne $info.started -or $target.Path -ine $node) {
            throw '酒馆进程路径或启动记录不匹配，已保留。'
        }
        $first = Get-TavernStopSnapshot $target.Id
        Wait-TavernHttps $target.Id
        if ($record.control -and !$Force) {
            $reply = Send-TavernControl $target.Id $record.control 'check'
            if ($reply -ne 'idle') { throw "酒馆仍有活动请求或未确认空闲 ($reply)，已保留。" }
        }
        Start-Sleep -Milliseconds 250
        $again = Get-TavernState
        if (!$again -or $again.id -ne $info.id -or $again.started -ne $info.started -or !(Test-LocalOwner $again)) {
            throw '酒馆归属已发生变化，已保留。'
        }
        $second = Get-TavernStopSnapshot $target.Id
        if ($first.Listener -ne $second.Listener -or $first.Instance -cne $second.Instance -or $first.Mvu -cne $second.Mvu -or
            (Get-TavernGuardListener $target.Id) -ne $second.Listener -or
            $handle.IsClosed -or $target.WaitForExit(0)) { throw '停止检查期间服务状态已变化，已保留。' }
        if ($DryRun) { Write-Host '[DryRun] 已完成停止预检，未停止酒馆、守护或模型。'; return }
        Stop-TavernNode $target $record.control
        if (!$target.WaitForExit(0)) { throw '尚未确认酒馆退出。' }
        try { Stop-OrphanPlanner $target } catch { Write-Warning "18119 回收未确认。$($_.Exception.Message)" }
        if (Test-LocalOwner $info) { Remove-Item -LiteralPath $state -ErrorAction Stop }
    } finally { $target.Dispose() }
    if ($second.Mvu) { & $brain stop-mvu-cpu -Tavern -ExpectedOwner $second.Mvu }
    Write-Host '本地 SillyTavern 已关闭，未停止 GPU 模型、守护或独立启动的 MVU。'
    exit 0
}
if(!$info -and $Mode -eq 'open'){
    if (!(Test-Path -LiteralPath (Join-Path $TavernRoot 'server.js') -PathType Leaf)) { throw 'ST_ROOT 缺少 server.js' }
    [void][IO.Directory]::CreateDirectory($StateDir)
    $env:NODE_ENV='production'
    $verified = $false
    $probe = $null
    $temp = $null
    $timer = [Diagnostics.Stopwatch]::StartNew()
    $deadlineMs = 45000
    $token = [guid]::NewGuid().ToString('N')
    $preload = Get-ShutdownImport $token
    $child=Start-Process -WindowStyle Hidden -FilePath $node -ArgumentList @($preload,'server.js','--port','8000','--browserLaunchEnabled','false') -WorkingDirectory $TavernRoot -PassThru
    try {
        $handle = $child.SafeHandle
        if (!$handle -or $handle.IsInvalid -or $handle.IsClosed -or $child.WaitForExit(0)) {
            throw '无法确认启动的 Node 进程句柄。'
        }
        $verified = $true
        $started = $child.StartTime.ToUniversalTime().Ticks.ToString()
        Write-Host '正在启动 SillyTavern …'

        # Bound the whole probe, including CIM and HTTP, by the same startup deadline.
        $probe = [PowerShell]::Create()
        $null = $probe.AddScript(${function:Get-TavernState}.ToString()).AddArgument($child.Id).AddArgument($url)
        $probeTimedOut = $false
        while ($timer.ElapsedMilliseconds -lt $deadlineMs) {
            $pending = $probe.BeginInvoke()
            $remaining = $deadlineMs - $timer.ElapsedMilliseconds
            if ($remaining -le 0 -or !$pending.AsyncWaitHandle.WaitOne([int]$remaining)) {
                $probeTimedOut = $true
                break
            }
            $info = $probe.EndInvoke($pending)[0]
            if ($info) { break }
            $remaining = $deadlineMs - $timer.ElapsedMilliseconds
            if ($remaining -le 0) { break }
            if ($child.WaitForExit([Math]::Min(500, [int]$remaining))) {
                throw '酒馆启动失败，请检查 8000 端口和安装目录。'
            }
        }
        if (!$info) { throw '酒馆启动超时（45 秒），未打开浏览器。' }
        if ($info.id -ne $child.Id -or $info.started -ne $started -or $child.WaitForExit(0)) {
            throw '服务进程身份已变化，未打开浏览器。'
        }

        if ((Send-TavernControl $child.Id $token 'check') -notin 'idle','busy') {
            throw '酒馆未建立正常退出通道。'
        }
        $info | Add-Member -NotePropertyName control -NotePropertyValue $token
        $bytes = [Text.Encoding]::UTF8.GetBytes(($info | ConvertTo-Json))
        $temp = "$state.$($child.Id).tmp"
        $stream = [IO.File]::Open($temp, 'CreateNew', 'Write', 'None')
        try {
            $stream.Write($bytes, 0, $bytes.Length)
            $stream.Flush($true)
        } finally { $stream.Dispose() }
        if ($child.WaitForExit(0)) { throw '酒馆在写入状态前已退出。' }
        [IO.File]::Move($temp, $state, $true)
        $temp = $null
    } catch {
        if ($verified -and !$handle.IsClosed -and !$child.WaitForExit(0)) {
            $child.Kill()
            if (!$child.WaitForExit(5000)) { Write-Warning '未能确认启动失败的 Node 进程已退出。' }
        }
        throw
    } finally {
        $child.Dispose()
        if ($probe) {
            if ($probeTimedOut -or $probe.InvocationStateInfo.State -eq 'Running') {
                $stopHandle = $probe.BeginStop($null, $null)
                if ($stopHandle.AsyncWaitHandle.WaitOne(2000)) {
                    try { $probe.EndStop($stopHandle) } catch {}
                    $probe.Dispose()
                }
            } else {
                $probe.Dispose()
            }
        }
        if ($temp) { [IO.File]::Delete($temp) }
    }
}
try {
    if ($Mode -eq 'open') { & $brain start-mvu-cpu -Tavern }
    else { & $brain status-mvu-cpu }
} catch { Write-Warning ('MVU CPU 服务异常：' + $_.Exception.Message) }
if(!$info){Write-Host '服务未运行。';exit 0}
Write-Host ('SillyTavern '+$info.version+'  '+$url+'  PID '+$info.id)
if($Mode -eq 'open' -and !$NoOpen){Start-Process -FilePath $url}
