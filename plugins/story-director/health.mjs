import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { local, listening } from './local.mjs';
import { models } from './contract.mjs';

export const minimumFree = kind => kind === 'video' ? 14000 : 8000;

export async function gpuMemory(signal) {
    const { stdout } = await promisify(execFile)('nvidia-smi', [
        '--query-gpu=memory.used,memory.free,memory.total', '--format=csv,noheader,nounits',
    ], { signal, windowsHide: true, timeout: 4000 });
    const [usedMiB, freeMiB, totalMiB] = stdout.trim().split(/\r?\n/)[0].split(',').map(Number);
    if (![usedMiB, freeMiB, totalMiB].every(Number.isFinite) || totalMiB <= 0 ||
        usedMiB < 0 || freeMiB < 0 || freeMiB > totalMiB) throw new Error('显存读取失败');
    return { freeMiB, usedMiB, totalMiB };
}

// ComfyUI 0.44 uses cudaMallocAsync + comfy-aimdo, so torch_vram_total reports
// ~32 MiB even when MOSS caches 10+ GiB of models. Query the exact dedicated
// VRAM of the :8189 process from Windows WDDM GPU performance counters.
export async function mossDedicatedMemory(signal) {
    const script = [
        '$pids = @(Get-NetTCPConnection -LocalPort 8189 -State Listen -ErrorAction SilentlyContinue | Select-Object -ExpandProperty OwningProcess -Unique)',
        'if (!$pids.Count) { "0"; exit 0 }',
        '$sum = 0L',
        'foreach ($r in (Get-CimInstance Win32_PerfFormattedData_GPUPerformanceCounters_GPUProcessMemory -ErrorAction SilentlyContinue)) {',
        '  foreach ($p in $pids) { if ($r.Name -like "pid_${p}_*") { $sum += [int64]$r.DedicatedUsage } }',
        '}',
        '[math]::Floor($sum / 1MB)',
    ].join('; ');
    const { stdout } = await promisify(execFile)('pwsh', [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-Command', script,
    ], { signal, windowsHide: true, timeout: 5000 });
    const mib = Number(stdout.trim().split(/\r?\n/).pop());
    return Number.isFinite(mib) && mib >= 0 ? mib : 0;
}

const messages = {
    gemma_running: ['Gemma 仍在运行或占着端口。', '停止 PolyStrata 并确认 Gemma 已卸载，再刷新状态。'],
    gemma_unknown: ['暂时无法确认 Gemma 是否已退出。', '请稍候再检查本机 8097 端口，确认已卸载再生成。'],
    moss_offline: ['连不上 MOSS 或读不到队列。', '启动本机 8189 端口的 MOSS 后重试。'],
    moss_busy: ['MOSS 还有其他任务。', '等队列清空后再试。'],
    job_active: ['已有任务正在使用绘图服务。', '等任务结束或取消当前任务后再试。'],
    gpu_release_failed: ['没能让 MOSS 释放显存，已暂停生成。', '请检查本机 8189 端口的 MOSS，等队列空闲再重试。'],
    gpu_busy: ['可用显存不足或无法读取显存。', '请检查显卡状态，关闭其他占用显存的程序或释放模型后重试。'],
};
export function blocker(code, kind, gpu) {
    if (!code) return null;
    if (code === 'gpu_busy' && kind) {
        const current = gpu?.totalMiB && Number.isFinite(gpu.freeMiB) ? '当前可用 ' + gpu.freeMiB + ' MiB' : '未能读取可用显存';
        return {
            code, message: current + '，' + (kind === 'video' ? '视频' : '漫画') + '至少需要 ' + minimumFree(kind) + ' MiB 显存。',
            hint: kind === 'video'
                ? '请关闭其他占用显卡的程序，释放显存后先试「流畅无声 · 约 5 秒」。仍不足时可先画漫画。'
                : '请关闭其他占用显卡的程序，在工坊中释放显存后重试。',
        };
    }
    const [message, hint] = messages[code];
    return { code, message, hint };
}

export async function health({ kind = 'comic', activeJobId = null, model = models[0], signal,
    request = local, occupied = listening, memory = gpuMemory,
    mossMemory = request === local ? mossDedicatedMemory : async () => 0, afterFree = false } = {}) {
    const probe = (port, path, allowError = false) =>
        request(port, path, { signal, timeout: 2200, allowError }).catch(() => null);
    const gemmaPort = async () => {
        const first = await occupied(8097, signal);
        signal?.throwIfAborted();
        return first === null ? occupied(8097, signal) : first;
    };
    const [guard, poly, portOpen, stats, queue, cpu, gpu] = await Promise.all([
        probe(18098, '/health', true), probe(8097, '/v1/status', true), gemmaPort(),
        probe(8189, '/system_stats'), probe(8189, '/queue'), probe(18119, '/health'),
        memory(signal).catch(() => ({ freeMiB: 0, usedMiB: 0, totalMiB: 0 })),
    ]);
    signal?.throwIfAborted();
    const busy = !!(guard?.busy || guard?.proxyBusy || poly?.busy);
    const online = !!(poly || portOpen || guard?.loaded || busy);
    const unknown = !online && portOpen === null;
    const gemma = { online, guardOnline: !!guard, busy, detail: busy ? 'busy' : online ? 'running' : unknown ? 'unknown' : 'stopped' };
    const queueRunning = queue?.queue_running?.length ?? 0;
    const queuePending = queue?.queue_pending?.length ?? 0;
    const ready = !!stats && Array.isArray(queue?.queue_running) && Array.isArray(queue?.queue_pending);
    const moss = { online: ready, queueRunning, queuePending,
        detail: !ready ? 'offline' : queueRunning + queuePending ? 'busy' : 'ready' };
    const cpuPlanner = { running: cpu?.status === 'ok', model, availableModels: models };
    // MOSS's own VRAM reservation can be reclaimed via /free. Under ComfyUI 0.44
    // cudaMallocAsync + comfy-aimdo, torch_vram_total stays tiny (~32 MiB), so
    // fall back to the :8189 process's exact WDDM dedicated usage when needed.
    const reserved = Number(stats?.devices?.[0]?.torch_vram_total ?? 0) / 1024 ** 2;
    let mossMiB = !afterFree && Number.isFinite(reserved) ? Math.max(0, reserved) : 0;
    const requiredFreeMiB = minimumFree(kind);
    if (ready && !afterFree && gpu.totalMiB > 0 && Number.isFinite(gpu.freeMiB) &&
        gpu.freeMiB + mossMiB < requiredFreeMiB) {
        const dedicated = await mossMemory(signal).catch(() => 0);
        if (Number.isFinite(dedicated) && dedicated > mossMiB) mossMiB = dedicated;
    }
    const reclaimable = !afterFree ? Math.min(gpu.usedMiB, mossMiB) : 0;
    const low = !Number.isFinite(gpu.freeMiB) || !(gpu.totalMiB > 0) ||
        !(gpu.freeMiB + reclaimable >= requiredFreeMiB);
    const code = online ? 'gemma_running' : unknown ? 'gemma_unknown' : !ready ? 'moss_offline' : activeJobId ? 'job_active'
        : queueRunning + queuePending ? 'moss_busy' : low ? 'gpu_busy' : null;
    return { ok: true, readyForArt: !code, gemma, moss, gpu, requiredFreeMiB, cpuPlanner, activeJobId,
        blocker: blocker(code, kind, gpu) };
}
