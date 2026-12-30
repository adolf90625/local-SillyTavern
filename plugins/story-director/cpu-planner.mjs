import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import { promisify } from 'node:util';
import { setTimeout as sleep } from 'node:timers/promises';
import { completion, inputsFor, normalizeBoard, rules, rulesSingle, validBoard } from './storyboard.mjs';
import { GEMMA4_26B_A4B, QWEN3_4B, QWEN35_4B, RPBIZKIT_GEMMA4_V2_Q8 } from './contract.mjs';
import { local, listening, ownsPlannerPort } from './local.mjs';

const modelFile = name => path.join(process.env.LOCAL_MODELS_DIR || 'models', name);
const executable = process.env.LLAMA_SERVER_BIN || 'llama-server.exe';
const qwenSettings = {
    executable,
    threads: 12, deadlineMs: 120000, requestTimeoutMs: 90000,
};
const gemma4Settings = {
    executable,
    threads: 8, passes: 2,
};
const cpuModels = new Map([
    [QWEN3_4B, { ...qwenSettings, file: modelFile('Qwen3-4B.Q4_K_M.gguf'), passes: 2, fallbacks: [] }],
    [QWEN35_4B, { ...qwenSettings, file: modelFile('Qwen3.5-4B-Q4_K_M.gguf'), passes: 1, fallbacks: [QWEN3_4B] }],
    [GEMMA4_26B_A4B, {
        ...gemma4Settings, file: modelFile('gemma-4-26B-A4B-it-UD-IQ4_XS.gguf'),
        deadlineMs: 150000, requestTimeoutMs: 110000, fallbacks: [QWEN3_4B],
    }],
    [RPBIZKIT_GEMMA4_V2_Q8, {
        ...gemma4Settings, file: modelFile('RPBizkit-Gemma4-v2-26B-A4B.Q8_0.gguf'),
        deadlineMs: 165000, requestTimeoutMs: 120000, fallbacks: [GEMMA4_26B_A4B, QWEN3_4B],
    }],
]);

class UnmanagedPort extends Error {}

async function killTree(pid, timeout) {
    if (process.platform !== 'win32') return;
    await promisify(execFile)(path.join(process.env.SystemRoot, 'System32', 'taskkill.exe'),
        ['/PID', String(pid), '/T', '/F'], { timeout, windowsHide: true });
}

async function waitForClose(child, timeout) {
    let timer;
    try {
        return await Promise.race([child.closed, new Promise(resolve => { timer = setTimeout(resolve, timeout, false); })]);
    } finally {
        clearTimeout(timer);
    }
}

export class CpuPlanner {
    constructor({ request = local, launch = spawn, occupied = listening, idleMs = 360000,
        ownsPort = ownsPlannerPort, forceStop = killTree, stopMs = 4000 } = {}) {
        Object.assign(this, { request, launch, occupied, idleMs, ownsPort, forceStop, stopMs });
    }

    get model() { return this.instance?.name ?? QWEN3_4B; }

    async stop() {
        clearTimeout(this.timer);
        const child = this.instance;
        if (!child) return true;
        child.stopping ??= this.terminate(child);
        return child.stopping;
    }

    async terminate(child) {
        const { process: handle, pid } = child;
        const half = Math.ceil(this.stopMs / 2);
        let sent;
        try { sent = handle.kill(); }
        catch { sent = false; }
        if (sent !== false && !child.killFailed && await waitForClose(child, half)) return true;
        if (this.instance === child && Number.isSafeInteger(pid) && pid > 0 && handle.pid === pid &&
            handle.exitCode == null && handle.signalCode == null) {
            try {
                Promise.resolve(this.forceStop(pid, half)).catch(() => console.warn('[story-director] CPU process tree termination failed'));
            } catch {
                console.warn('[story-director] CPU process tree termination failed');
            }
        }
        const closed = await waitForClose(child, half);
        if (!closed) console.warn('[story-director] CPU process exit unconfirmed');
        return closed;
    }

    async verify(child, signal, peerPort) {
        let owned;
        try { owned = await this.ownsPort(child.pid, signal, peerPort); }
        catch { owned = false; }
        signal.throwIfAborted();
        if (owned !== true || !Number.isSafeInteger(child.pid) || child.pid <= 0 || child.process.pid !== child.pid ||
            this.instance !== child || child.stopping || child.process.exitCode != null || child.process.signalCode != null) {
            throw new UnmanagedPort('127.0.0.1:18119 无法确认监听进程，已改用规则分镜。');
        }
    }

    async start(name, signal) {
        clearTimeout(this.timer);
        if (this.instance?.name !== name) {
            if (!await this.stop()) throw new UnmanagedPort('CPU process exit unconfirmed');
            signal.throwIfAborted();
            const open = await this.occupied(18119, signal);
            signal.throwIfAborted();
            if (open !== false) {
                const status = await this.request(18119, '/health', { timeout: 2000, signal }).catch(() => null);
                signal.throwIfAborted();
                // A healthy HTTP reply is not proof of ownership. No prompts
                // or process signals ever go to an unowned listener.
                const detail = status?.status === 'ok' ? '健康检查正常，但不是本插件受管的 llama-server'
                    : '无法确认 llama-server 健康状态';
                throw new UnmanagedPort('127.0.0.1:18119 ' + detail + '，已改用规则分镜，未发送剧情或终止进程。');
            }
            const { executable, file, threads } = cpuModels.get(name);
            const apiKey = randomBytes(32).toString('hex');
            const processHandle = this.launch(executable, [
                '--model', file, '--host', '127.0.0.1', '--port', '18119',
                '--device', 'none', '--gpu-layers', '0', '--no-kv-offload', '--no-op-offload',
                '--fit', 'off', '--ctx-size', '4096', '--parallel', '1', '--threads', String(threads),
                '--reasoning', 'off', '--no-webui', '--api-key', apiKey,
            ], { env: { ...process.env, CUDA_VISIBLE_DEVICES: '-1' }, stdio: 'ignore', windowsHide: true });
            const instance = this.instance = { process: processHandle, pid: processHandle.pid, name, apiKey };
            instance.closed = new Promise(resolve => {
                const finish = () => {
                    if (this.instance === instance) this.instance = null;
                    resolve(true);
                };
                processHandle.on('error', () => {
                    if (!instance.pid) finish(); // Spawn failed before the OS assigned a PID.
                    else instance.killFailed = true;
                });
                processHandle.once('close', finish);
            });
        }
        const child = this.instance;
        while (child && this.instance === child && !child.stopping) {
            signal.throwIfAborted();
            const health = await this.request(18119, '/health', { timeout: 2000, signal }).catch(() => null);
            if (health?.status === 'ok') {
                await this.verify(child, signal);
                return child;
            }
            if (this.instance !== child) break;
            await sleep(350, undefined, { signal });
        }
        throw new Error('CPU 模型启动失败');
    }

    async plan(body, signal, input = inputsFor(body)) {
        const { plannerModel: name, layout = '3panel' } = body.options;
        const attempts = cpuModels.has(name) ? [name, ...cpuModels.get(name).fallbacks] : [];
        for (const model of attempts) {
            const { deadlineMs, requestTimeoutMs, passes } = cpuModels.get(model);
            const deadline = AbortSignal.any([signal, AbortSignal.timeout(deadlineMs)]);
            try {
                const child = await this.start(model, deadline);
                // Retries reuse the warm model and share its startup deadline.
                const body = completion(input, layout);
                for (let pass = 0; pass < passes; pass++) {
                    deadline.throwIfAborted();
                    await this.verify(child, deadline);
                    const result = await this.request(18119, '/v1/chat/completions', {
                        signal: deadline, body, timeout: requestTimeoutMs, apiKey: child.apiKey,
                        verifySocket: (port, signal) => this.verify(child, signal, port),
                    });
                    deadline.throwIfAborted();
                    const choice = result?.choices?.[0];
                    let board;
                    try { board = normalizeBoard(JSON.parse(choice?.message?.content), input.appearance, layout); }
                    catch { /* Invalid JSON is retried without logging story text. */ }
                    if (choice?.finish_reason !== 'length' && !choice?.message?.refusal && validBoard(board, input.appearance, layout)) {
                        this.timer = setTimeout(() => this.stop(), this.idleMs);
                        this.timer.unref();
                        return { ...board, appearance: input.appearance, plannerUsed: model };
                    }
                    body.messages[0].content += ' Retry with short, distinct ASCII English phrases. Use no Chinese characters in ANY field.';
                }
                throw new Error();
            } catch (err) {
                if (err instanceof UnmanagedPort) {
                    console.warn('[story-director]', err.message);
                    await this.stop();
                    break;
                }
                if (!signal.aborted) console.warn('[story-director] CPU 提词失败或分镜校验未通过，切换备选方案。', model);
                if (!await this.stop()) break;
                signal.throwIfAborted();
            }
        }
        signal.throwIfAborted();
        return layout === 'single' ? rulesSingle(input) : rules(input);
    }
}
