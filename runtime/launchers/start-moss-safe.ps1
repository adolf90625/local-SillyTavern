#Requires -Version 7.0
[CmdletBinding(PositionalBinding=$false)]
param([switch]$DryRun, [switch]$NoOpen)
$ErrorActionPreference = 'Stop'
. "$PSScriptRoot\..\tavern-gemma4-rp\gpu-runtime.ps1"
$ComfyRoot = Get-LocalSetting 'COMFY_ROOT'
$MossPython = Get-LocalSetting 'COMFY_PYTHON'
if ($env:COMFY_ENTRY) { $MossEntry = Get-LocalSetting 'COMFY_ENTRY' }

function Assert-NoGpuModel {
    $ports = Get-ListeningPorts
    foreach ($port in $GpuModelPorts) {
        if ($port -in $ports) {
            throw "检测到本地 GPU 模型正在端口 $port 运行，请先关闭本地模型再启动 MOSS，避免爆显存。"
        }
    }
}
function Assert-MossStart {
    foreach ($file in $MossPython, $MossEntry) {
        if (!(Test-Path -LiteralPath $file -PathType Leaf)) { throw "MOSS 启动文件缺失 $file" }
    }
    $vram = Get-VramMiB
    if ($vram.Free -lt 10000) {
        try {
            $apps = (Invoke-GpuQuery '--query-compute-apps=pid,process_name,used_gpu_memory') -join [Environment]::NewLine
            if (!$apps) { $apps = '驱动未列出计算进程。' }
        } catch { $apps = $_.Exception.Message }
        throw "可用显存仅 $($vram.Free) MiB，启动 MOSS 至少需要 10000 MiB。GPU 计算进程 (PID, 名称, MiB) $([Environment]::NewLine)$apps"
    }
    Write-Host "MOSS 启动预检通过，GPU 0 可用显存 $($vram.Free) MiB。"
}
function Assert-MossHealth($Target) {
    $stats = Read-LocalJson 8189 '/system_stats'
    if ($stats.system -isnot [pscustomobject] -or $stats.devices -isnot [array]) {
        throw '8189 返回的 system_stats 缺少有效的 system 或 devices。'
    }
    $current = Get-MossListener
    if (!$current -or $current.Id -ne $Target.Id -or $current.Created -ne $Target.Created) {
        throw 'MOSS 健康检查期间进程已变化。'
    }
}

$lock = Enter-GpuLauncher
try {
    Show-EccWarning
    Assert-NoGpuModel
    $target = Get-MossListener
    if ($target) {
        Assert-MossHealth $target
        Write-Host "MOSS 已就绪 (PID $($target.Id))。"
    } else {
        Assert-MossStart
        if (!$DryRun) {
            Assert-NoGpuModel
            if (8189 -in (Get-ListeningPorts)) { throw '8189 监听已变化，已取消启动。' }
            # Pin the Python process until its loopback listener and queue are verified.
            $child = Start-Process -FilePath $MossPython -WindowStyle Hidden -PassThru -WorkingDirectory $ComfyRoot -ArgumentList ('"' + $MossEntry + '" --listen 127.0.0.1 --port 8189')
            $ready = $false
            try {
                [void]$child.Handle
                $timer = [Diagnostics.Stopwatch]::StartNew()
                $reason = '尚无监听'
                while ($timer.Elapsed.TotalSeconds -lt 90) {
                    if ($child.WaitForExit(500)) { throw "ComfyUI 启动器已退出 ($($child.ExitCode))。" }
                    $target = Get-MossListener
                    if (!$target) { continue }
                    if ($target.Id -ne $child.Id -or [math]::Abs(($target.Created - $child.StartTime).TotalMilliseconds) -gt 1) {
                        throw '8189 并非本次启动的 MOSS，拒绝接管。'
                    }
                    try { Assert-MossHealth $target } catch { $reason = $_.Exception.Message; continue }
                    $ready = $true
                    break
                }
                if (!$ready) { throw "MOSS 90 秒内未就绪 ($reason)。" }
            } finally {
                try {
                    if (!$ready -and !$child.WaitForExit(0)) {
                        $child.Kill($true)
                        if (!$child.WaitForExit(10000)) { throw '本次 MOSS 启动器未确认退出。' }
                    }
                } finally { $child.Dispose() }
            }
        }
    }
    if ($DryRun) { Write-Host '[DryRun] MOSS :8189 未启动、未打开浏览器、未更改标记。'; return }
    Clear-LocalComfyBlock
    Assert-MossHealth $target
    Write-Host "MOSS :8189 健康检查通过 (PID $($target.Id))。"
    if (!$NoOpen) { Start-Process -FilePath 'http://127.0.0.1:8189/' }
} finally { Exit-GpuLauncher $lock }
