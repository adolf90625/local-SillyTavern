#Requires -Version 7.0
param(
    [ValidateSet('start-mvu-cpu','status-mvu-cpu','check-stop-mvu-cpu','stop-mvu-cpu')]
    [string]$Action = 'status-mvu-cpu',
    [switch]$Tavern,
    [string]$ExpectedOwner
)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\..\tavern-gemma4-rp\gpu-runtime.ps1"
$root = $PSScriptRoot
$node = Get-LocalNode
$mvuEntry = Join-Path $root 'mvu-cpu-server.mjs'
$mvuPort = if ($env:MVU_CPU_PORT) { $env:MVU_CPU_PORT } else { 18120 }
function Get-MvuHealth {
  $h = Read-LocalJson $mvuPort '/health'
  if ($h.service -cne 'mvu-cpu-server' -or $h.ok -ne $true -or $h.port -ne [int]$mvuPort -or
      $h.model -cne 'qwen3-4b' -or $h.vramMb -ne 0 -or $h.backendState -notin 'idle','starting','ready' -or
      $h.inFlight -notin 0,1 -or $null -eq $h.queueLength -or $h.queueLength -lt 0) { throw "无法确认 MVU CPU :$mvuPort 身份。" }
  return $h
}
function Get-MvuCpu {
  $conn = Get-LoopbackOwner $mvuPort
  if (!$conn) { return }
  if ($conn.LocalAddress -ne '127.0.0.1') { throw "MVU CPU :$mvuPort 非回环监听，拒绝接管。" }
  $owner = Get-CimInstance Win32_Process -Filter "ProcessId=$($conn.OwningProcess)" -ErrorAction Stop
  if (!$owner.CreationDate) { throw '无法核实 MVU 进程身份。' }
  $h = Get-MvuHealth
  $mode = 'external'
  $pipe = $null
  $pattern = '^\s*(?:"[^"]+"|\S+)\s+"?' + [regex]::Escape($mvuEntry) + '"?\s+--(managed|tavern)=([a-f0-9]{32})\s*$'
  if ($owner.ExecutablePath -ieq $node -and $owner.CommandLine -match $pattern) {
    $mode = $Matches[1]
    $pipe = 'mvu-cpu-' + $Matches[2]
  }
  return [pscustomobject]@{ Owner=$owner; Health=$h; Mode=$mode; Pipe=$pipe }
}
function Show-MvuCpu($cpu = (Get-MvuCpu)) {
  if (!$cpu) { return "MVU CPU :$mvuPort STOPPED" }
  $h = $cpu.Health
  if ($h.assetsOk -eq $false) { Write-Warning ("MVU CPU 缺少资产 " + ($h.missingAssets -join ', ')) }
  if ($h.backendState -eq 'idle' -and $h.backendPortOccupied) { Write-Warning "MVU 后端 :$($h.backendPort) 已占用或不可用，未接管。" }
  return ("MVU CPU :$mvuPort RUNNING pid=$($cpu.Owner.ProcessId) owner=$($cpu.Mode) " +
    "backend=:$($h.backendPort) $($h.backendState) pid=$($h.backendPid) inFlight=$($h.inFlight) queue=$($h.queueLength) VRAM=0 MiB")
}
function Send-MvuStop([string]$PipeName) {
  $client = [IO.Pipes.NamedPipeClientStream]::new('.', $PipeName, [IO.Pipes.PipeDirection]::Out)
  try {
    $client.Connect(1500)
    $client.Write([Text.Encoding]::ASCII.GetBytes('stop'), 0, 4)
  } finally { $client.Dispose() }
}
function Start-MvuCpu {
  $cpu = Get-MvuCpu
  if ($cpu) { Show-MvuCpu $cpu; return }
  $mode = if ($Tavern) { 'tavern' } else { 'managed' }
  $token = [guid]::NewGuid().ToString('N')
  $child = Start-Process -FilePath $node -ArgumentList ('"' + $mvuEntry + '" --' + $mode + '=' + $token) -WorkingDirectory $root -WindowStyle Hidden -PassThru
  try {
    $timer = [Diagnostics.Stopwatch]::StartNew()
    while ($timer.ElapsedMilliseconds -lt 8000) {
      if ($child.WaitForExit(150)) { throw "MVU CPU :$mvuPort 启动失败，请检查端口和 Node 版本。" }
      try { $cpu = Get-MvuCpu } catch { continue }
      if (!$cpu) { continue }
      if ($child.WaitForExit(0) -or $cpu.Owner.ProcessId -ne $child.Id -or $cpu.Pipe -cne "mvu-cpu-$token") {
        throw "MVU CPU :$mvuPort 归属已变化，拒绝接管。"
      }
      Show-MvuCpu $cpu
      return
    }
    throw "MVU CPU :$mvuPort 未就绪。"
  } catch {
    if (!$child.WaitForExit(0)) {
      try { Send-MvuStop "mvu-cpu-$token" } catch { Write-Warning '启动检查失败，未能通知 MVU CPU 退出。' }
    }
    throw
  } finally { $child.Dispose() }
}
function Stop-MvuCpu([switch]$CheckOnly) {
  $cpu = Get-MvuCpu
  if (!$cpu -or ($Tavern -and $cpu.Mode -ne 'tavern')) { return }
  if (!$cpu.Pipe) { throw "MVU CPU :$mvuPort 非启动器管理，已保留。" }
  $stamp = "$($cpu.Owner.ProcessId)-$($cpu.Owner.CreationDate.ToUniversalTime().Ticks)-$($cpu.Pipe)"
  if ($ExpectedOwner -and $stamp -cne $ExpectedOwner) { throw 'MVU CPU 实例已变化，已保留。' }
  if ($cpu.Health.inFlight -or $cpu.Health.queueLength) { throw "MVU CPU :$mvuPort 正在推理或排队，请稍后再关闭。" }
  if ($CheckOnly) { return $stamp }
  # Stop-Process on Windows skips Node shutdown hooks. Let the wrapper reap its own child.
  $proc = Get-Process -Id $cpu.Owner.ProcessId -ErrorAction Stop
  try {
    [void]$proc.Handle
    if ($proc.WaitForExit(0) -or [Math]::Abs(($proc.StartTime - [datetime]$cpu.Owner.CreationDate).TotalMilliseconds) -gt 1) {
      throw 'MVU CPU 进程已变化，已保留。'
    }
    Send-MvuStop $cpu.Pipe
    if (!$proc.WaitForExit(7000)) { throw 'MVU CPU 未确认退出，可能有新请求，未强杀。' }
    Write-Host "MVU CPU :$mvuPort 已关闭。"
  } finally { $proc.Dispose() }
}

switch ($Action) {
    'start-mvu-cpu' { Start-MvuCpu }
    'status-mvu-cpu' { Show-MvuCpu }
    'check-stop-mvu-cpu' { Stop-MvuCpu -CheckOnly }
    'stop-mvu-cpu' { Stop-MvuCpu }
}
