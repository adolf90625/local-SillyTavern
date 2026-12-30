// Local OpenAI adapter for the CPU-only MVU model. No GPU service dependencies.
import http from 'node:http';
import net from 'node:net';
import { spawn, execFile } from 'node:child_process';
import { accessSync, appendFileSync, constants, renameSync, statSync } from 'node:fs';
import { delimiter, isAbsolute, join } from 'node:path';
import { once } from 'node:events';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';

const host = '127.0.0.1';
const model = 'qwen3-4b';
const modelInfo = { id: model, object: 'model', created: 0, owned_by: 'local' };
const aliases = new Set([model, 'qwen3:4b', 'mvu', 'mvu-cpu', model + '.q4_k_m.gguf']);
const windows = process.platform === 'win32';
const winTool = name => join(process.env.SystemRoot, 'System32', name + '.exe');
const chatPath = '/v1/chat/completions';
const fields = [
    'messages', 'temperature', 'top_p', 'stop', 'stream', 'stream_options', 'seed', 'n',
    'presence_penalty', 'frequency_penalty', 'logit_bias', 'logprobs', 'top_logprobs',
    'response_format', 'tools', 'tool_choice', 'parallel_tool_calls', 'functions', 'function_call',
];
const failure = (status, code, message) => Object.assign(new Error(message), { status, code });

function setting(env, key, fallback, max = 65535) {
    const n = Number(env[key] ?? fallback);
    if (!Number.isInteger(n) || n < 1 || n > max) throw new Error('Invalid ' + key);
    return n;
}

function normalize(body) {
    if (!body || !Array.isArray(body.messages) || !body.messages.length ||
        (body.stream != null && typeof body.stream !== 'boolean')) {
        throw failure(400, 'invalid_request', 'Expected messages and an optional boolean stream.');
    }
    // ST may add max_completion_tokens from a preset after JSR sets max_tokens.
    const limit = body.max_tokens ?? body.max_completion_tokens ?? 2048;
    if (!Number.isSafeInteger(limit) || limit < 1) {
        throw failure(400, 'invalid_tokens', 'Expected a positive integer token limit.');
    }
    const out = { model, max_tokens: Math.min(limit, 2048) };
    for (const key of fields) if (Object.hasOwn(body, key)) out[key] = body[key];
    return Buffer.from(JSON.stringify(out));
}

async function payload(req) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
        size += chunk.length;
        if (size > 4 * 1024 * 1024) {
            req.resume();
            throw failure(413, 'body_too_large', 'Request exceeds 4 MiB.');
        }
        chunks.push(chunk);
    }
    let body;
    try { body = JSON.parse(Buffer.concat(chunks).toString('utf8')); }
    catch { throw failure(400, 'invalid_json', 'Expected a JSON request body.'); }
    return normalize(body);
}

function json(res, status, data) {
    res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
    res.end(JSON.stringify(data));
}

function cors(req, res) {
    const origin = req.headers.origin;
    res.setHeader('Vary', 'Origin');
    if (origin !== undefined) {
        if (origin !== 'http://localhost:8000' && origin !== 'http://127.0.0.1:8000') {
            throw failure(403, 'origin_denied', 'Origin is not allowed.');
        }
        res.setHeader('Access-Control-Allow-Origin', origin);
    }
    if (req.method === 'OPTIONS') {
        res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
        res.setHeader('Access-Control-Allow-Headers', req.headers['access-control-request-headers'] ||
            'Content-Type, Authorization, X-Requested-With');
        res.setHeader('Access-Control-Max-Age', '600');
        res.writeHead(204).end();
        return true;
    }
    return false;
}

// Do not even send a probe to a server already on the backend port.
async function checkFree(port) {
    const probe = net.createServer(socket => socket.destroy());
    try {
        probe.listen({ host, port, exclusive: true });
        await once(probe, 'listening');
    } catch {
        throw failure(503, 'backend_port_busy', host + ':' + port + ' is occupied or unavailable. Refusing to adopt an external server.');
    } finally {
        if (probe.listening) await new Promise(resolve => probe.close(resolve));
    }
}

// A successful /health alone cannot identify a listener that raced the spawn.
async function verifyOwner(port, pid) {
    if (!windows) return;
    const { stdout } = await promisify(execFile)(winTool('netstat'), ['-ano', '-p', 'tcp'], {
        timeout: 3000, windowsHide: true, maxBuffer: 8 * 1024 * 1024,
    });
    const owns = stdout.split(/\r?\n/).some(line => {
        const [proto, local, remote, , owner] = line.trim().split(/\s+/);
        return proto === 'TCP' && local === host + ':' + port && remote === '0.0.0.0:0' && Number(owner) === pid;
    });
    if (!owns) throw failure(503, 'backend_owner_mismatch', 'Cannot verify managed listener on port ' + port + '.');
}

// Use direct loopback HTTP without redirects, browser headers, proxy agents or credentials.
function request(port, path, signal, data) {
    return new Promise((resolve, reject) => {
        const req = http.request({
            host, port, path, signal, agent: false, method: data ? 'POST' : 'GET',
            headers: data ? { 'Content-Type': 'application/json', 'Content-Length': data.length } : {},
        }, resolve);
        req.once('error', reject);
        req.end(data);
    });
}

async function ready(port, signal) {
    const res = await request(port, '/health', AbortSignal.any([signal, AbortSignal.timeout(1500)]));
    try {
        if (res.statusCode !== 200) return false;
        let body = '';
        for await (const chunk of res) {
            body += chunk;
            if (body.length > 8192) return false;
        }
        return JSON.parse(body).status === 'ok';
    } finally { res.destroy(); }
}

function alive(child) {
    return child?.pid > 0 && child.exitCode === null && child.signalCode === null;
}

// The supervisor is the sole handle holder. It enters the kill-on-close job
// BEFORE spawning llama, so even a crash during startup cannot strand the model.
// Its stdin has exactly one writer (this Node process). EOF also covers taskkill
// and crashes, which do not execute JS shutdown hooks. Fail closed on job errors.
const windowsJob = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type -TypeDefinition @'
using System;
using System.ComponentModel;
using System.Runtime.InteropServices;
public static class MvuJob {
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern IntPtr CreateJobObjectW(IntPtr security, IntPtr name);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool SetInformationJobObject(IntPtr job, int kind, byte[] info, int size);
    [DllImport("kernel32.dll", SetLastError=true)]
    static extern bool AssignProcessToJobObject(IntPtr job, IntPtr process);
    public static void Bind() {
        var job = CreateJobObjectW(IntPtr.Zero, IntPtr.Zero);
        // JOBOBJECT_EXTENDED_LIMIT_INFORMATION, BasicLimitInformation.LimitFlags
        var limits = new byte[IntPtr.Size == 8 ? 144 : 112];
        const uint JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000;
        BitConverter.GetBytes(JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE).CopyTo(limits, 16);
        if (job == IntPtr.Zero || !SetInformationJobObject(job, 9, limits, limits.Length) ||
            !AssignProcessToJobObject(job, new IntPtr(-1)))
            throw new Win32Exception(Marshal.GetLastWin32Error());
        // This raw non-inheritable handle lives until Windows tears down pwsh.
    }
}
'@
[MvuJob]::Bind()
$spec = ConvertFrom-Json -InputObject $env:MVU_JOB_SPEC
$info = [Diagnostics.ProcessStartInfo]::new($spec.file)
$info.UseShellExecute = $false
$info.CreateNoWindow = $true
$info.RedirectStandardInput = $info.RedirectStandardOutput = $info.RedirectStandardError = $true
$null = $info.Environment.Remove('MVU_JOB_SPEC')
foreach ($item in $spec.args) { $info.ArgumentList.Add($item) }
$inputPipe = [Console]::OpenStandardInput()
$eof = $inputPipe.ReadAsync([byte[]]::new(1), 0, 1)
if ($eof.IsCompleted) { exit 1 }
$backend = [Diagnostics.Process]::Start($info)
$backend.StandardInput.Close()
$out = $backend.StandardOutput.BaseStream.CopyToAsync([IO.Stream]::Null)
$err = $backend.StandardError.BaseStream.CopyToAsync([IO.Stream]::Null)
[Console]::WriteLine($backend.Id)
$wait = [Threading.Tasks.Task]::WhenAny([Threading.Tasks.Task[]]@($eof, $backend.WaitForExitAsync()))
$null = $wait.GetAwaiter().GetResult()
`;

function powerShellBin() {
    if (process.env.PWSH_BIN) return process.env.PWSH_BIN;
    for (const entry of (process.env.PATH || '').split(delimiter)) {
        const dir = entry.trim().replace(/^"(.*)"$/, '$1');
        if (!isAbsolute(dir)) continue;
        const file = join(dir, 'pwsh.exe');
        try {
            if (statSync(file, { throwIfNoEntry: false })?.isFile()) return file;
        } catch { /* Ignore inaccessible PATH entries. */ }
    }
    return join(process.env.ProgramFiles, 'PowerShell', '7', 'pwsh.exe');
}

export function spawnInJob(file, args, options) {
    const supervisor = spawn(powerShellBin(),
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', windowsJob], {
            ...options, stdio: ['pipe', 'pipe', 'ignore'],
            env: { ...options.env, MVU_JOB_SPEC: JSON.stringify({ file, args }) },
        });
    supervisor.stdin.on('error', () => supervisor.kill());
    supervisor.backendPid = null;
    let report = '';
    supervisor.stdout.on('data', chunk => {
        report += chunk;
        if (report.length > 24 || /[^\d\r\n]/.test(report)) return supervisor.kill();
        if (report.endsWith('\n')) supervisor.backendPid = Number(report);
    });
    return supervisor;
}

// Only use the ChildProcess retained from spawn. Never signal a PID found by port.
function forceChild(child) {
    if (alive(child)) child.kill('SIGKILL');
}

function backendPid(child) {
    return child && Object.hasOwn(child, 'backendPid') ? child.backendPid : child?.pid ?? null;
}

export class MvuServer {
    constructor({ env = process.env, launch = windows ? spawnInJob : spawn, startupMs = 120000,
        logFile = env.MVU_CPU_LOG || join(import.meta.dirname, 'mvu-cpu-server.log') } = {}) {
        this.port = setting(env, 'MVU_CPU_PORT', 18120);
        this.backendPort = setting(env, 'MVU_CPU_BACKEND_PORT', 18121);
        if (this.port === this.backendPort) throw new Error('MVU CPU ports must be distinct.');
        this.idleMs = setting(env, 'MVU_CPU_IDLE_MS', 1200000, 2147483647);
        this.ctxSize = setting(env, 'MVU_CPU_CTX_SIZE', 16384, 65536);
        this.executable = env.MVU_CPU_LLAMA_SERVER || env.LLAMA_SERVER_BIN || join(import.meta.dirname, 'llama-server.exe');
        this.modelPath = env.MVU_CPU_MODEL_PATH || join(env.LOCAL_MODELS_DIR || 'models', 'Qwen3-4B.Q4_K_M.gguf');
        this.launch = launch;
        this.startupMs = startupMs;
        this.logFile = logFile;
        this.queue = [];
        this.active = null;
        this.instance = null;
        this.server = http.createServer((req, res) => this.handle(req, res));
    }

    // Only internal event names, status codes and managed PIDs reach disk.
    log(event) {
        try {
            const line = new Date().toISOString() + ' ' + event + '\n';
            const size = statSync(this.logFile, { throwIfNoEntry: false })?.size ?? 0;
            if (size + Buffer.byteLength(line) > 2 * 1024 ** 2) renameSync(this.logFile, this.logFile + '.1');
            appendFileSync(this.logFile, line);
        } catch { /* An unavailable log must not interrupt response delivery. */ }
    }

    // Concurrent idle polls and the first generation share one exclusive bind.
    // Once a launch is reserved, never compete with its listener for the port.
    checkPort() {
        return this.probing ??= checkFree(this.backendPort).finally(() => { this.probing = null; });
    }

    async health() {
        const missingAssets = [];
        for (const [name, file] of [['executable', this.executable], ['model', this.modelPath]]) {
            try {
                const stat = statSync(file);
                if (!stat.isFile() || !stat.size) missingAssets.push(name);
                else accessSync(file, constants.R_OK);
            } catch { missingAssets.push(name); }
        }
        const backendPortOccupied = !!this.instance || await this.checkPort().then(() => false, () => true);
        return {
            ok: true, service: 'mvu-cpu-server', port: this.port, backendPort: this.backendPort, model,
            backendState: this.instance ? (this.instance.ready ? 'ready' : 'starting') : 'idle',
            backendPid: backendPid(this.instance?.child), inFlight: this.active ? 1 : 0,
            queueLength: this.queue.length, vramMb: 0,
            assetsOk: missingAssets.length === 0, missingAssets, backendPortOccupied,
        };
    }

    spawnBackend() {
        const child = this.launch(this.executable, [
            '--model', this.modelPath, '--alias', model, '--host', host, '--port', String(this.backendPort),
            '--device', 'none', '--gpu-layers', '0', '--no-kv-offload', '--no-op-offload', '--fit', 'off',
            '--ctx-size', String(this.ctxSize), '--parallel', '1', '--threads', '8', '--reasoning', 'off', '--no-webui',
        ], { env: { ...process.env, CUDA_VISIBLE_DEVICES: '-1' }, windowsHide: true, stdio: 'ignore' });
        const instance = this.instance = { child, ready: false };
        instance.closed = new Promise(resolve => {
            child.on('error', () => this.log('backend process error'));
            child.once('close', () => {
                if (this.instance === instance) this.instance = null;
                this.log('backend closed pid=' + backendPid(child));
                resolve();
            });
        });
        this.log('launch pid=' + child.pid);
        return instance;
    }

    async stopBackend() {
        clearTimeout(this.timer);
        const instance = this.instance;
        if (!instance) return;
        if (!instance.stopping) {
            instance.stopping = (async () => {
                const { child, closed } = instance;
                if (alive(child)) {
                    if (Object.hasOwn(child, 'backendPid')) child.stdin.end();
                    else child.kill('SIGTERM');
                }
                const fallback = setTimeout(() => forceChild(child), 1500);
                try { await closed; }
                finally { clearTimeout(fallback); }
            })();
        }
        await instance.stopping;
    }

    async ensureBackend(signal) {
        if (this.instance?.stopping) await this.instance.stopping;
        signal.throwIfAborted();
        if (!this.instance) {
            await this.checkPort();
            signal.throwIfAborted();
            this.spawnBackend();
        }
        const instance = this.instance;
        const started = AbortSignal.any([signal, AbortSignal.timeout(this.startupMs)]);
        try {
            while (!instance.ready && alive(instance.child)) {
                started.throwIfAborted();
                if (backendPid(instance.child) && await ready(this.backendPort, started).catch(() => false)) break;
                await delay(200, undefined, { signal: started });
            }
            if (!alive(instance.child)) throw failure(502, 'backend_exited', 'CPU backend failed to start or exited.');
            await verifyOwner(this.backendPort, backendPid(instance.child));
            started.throwIfAborted();
            if (!alive(instance.child)) throw failure(502, 'backend_exited', 'CPU backend exited.');
            if (!instance.ready) this.log('backend ready pid=' + backendPid(instance.child));
            instance.ready = true;
        } catch (err) {
            if (!instance.ready || !signal.aborted) await this.stopBackend();
            started.throwIfAborted(); // timers/promises wraps a deadline in AbortError.
            throw err;
        }
    }

    async forward({ data, res, controller }) {
        const { signal } = controller;
        await this.ensureBackend(signal);
        signal.throwIfAborted();
        const deadline = AbortSignal.any([signal, AbortSignal.timeout(600000)]);
        const upstream = await request(this.backendPort, chatPath, deadline, data);
        const type = upstream.headers['content-type'] || 'application/json';
        res.writeHead(upstream.statusCode, {
            'Content-Type': type, 'Cache-Control': 'no-cache, no-transform', 'X-Accel-Buffering': 'no',
        });
        res.flushHeaders();
        await pipeline(upstream, res, { signal: deadline });
        this.log('completion status=' + upstream.statusCode);
    }

    async drain() {
        if (this.active || this.closing) return;
        clearTimeout(this.timer);
        while (this.queue.length && !this.closing) {
            const item = this.active = this.queue.shift();
            try { await this.forward(item); }
            catch (err) { this.fail(item.res, err); }
            finally { this.active = null; }
        }
        if (this.instance && !this.closing) {
            this.timer = setTimeout(() => {
                this.log('idle timeout');
                void this.stopBackend();
            }, this.idleMs).unref();
        }
    }

    fail(res, err) {
        if (res.destroyed || res.headersSent) return res.destroy();
        const error = err.status ? err : err.name === 'TimeoutError' || err.cause?.name === 'TimeoutError'
            ? failure(504, 'backend_timeout', 'CPU backend timed out.')
            : failure(502, 'backend_unavailable', 'CPU backend is unavailable.');
        this.log('error ' + error.code);
        json(res, error.status, { error: { code: error.code, message: error.message,
            type: error.status < 500 ? 'invalid_request_error' : 'server_error' } });
    }

    async handle(req, res) {
        try {
            if (cors(req, res)) return;
            const path = req.url.split('?')[0];
            if (req.method === 'GET') {
                if (path === '/health') return json(res, 200, await this.health());
                if (/^\/(?:v1\/)?models\/?$/.test(path)) return json(res, 200, { object: 'list', data: [modelInfo] });
                const alias = path.match(/^\/(?:v1\/)?models\/([^/]+)$/)?.[1];
                if (alias && aliases.has(alias.toLowerCase())) return json(res, 200, modelInfo);
            }
            if (req.method !== 'POST' || path !== chatPath) throw failure(404, 'not_found', 'Unknown endpoint or model.');
            const data = await payload(req);
            if (res.destroyed) return;
            if (this.closing || this.queue.length >= 32) throw failure(503, 'unavailable', 'Service is stopping or queue is full.');
            const item = { data, res, controller: new AbortController() };
            res.once('close', () => {
                if (res.writableFinished) return;
                item.controller.abort();
                const index = this.queue.indexOf(item);
                if (index >= 0) this.queue.splice(index, 1);
            });
            this.queue.push(item);
            void this.drain();
        } catch (err) { this.fail(res, err); }
    }

    async listen() {
        this.server.listen({ host, port: this.port, exclusive: true });
        await once(this.server, 'listening');
        this.log('listening port=' + this.port);
    }

    async close() {
        this.closing = true;
        clearTimeout(this.timer);
        this.active?.controller.abort();
        for (const item of this.queue.splice(0)) item.res.destroy();
        const closed = new Promise(resolve => this.server.close(resolve));
        this.server.closeAllConnections();
        await Promise.all([closed, this.stopBackend()]);
        this.log('stopped');
    }
}

// On Windows Stop-Process bypasses Node's exit handlers. The two local launchers
// use a private named pipe to request an idle shutdown, never an HTTP route.
async function main() {
    const service = new MvuServer();
    let control;
    function shutdown() {
        if (service.closing) return;
        control?.close();
        void service.close();
    }
    process.on('SIGINT', shutdown);
    process.on('SIGTERM', shutdown);
    process.on('exit', () => forceChild(service.instance?.child));
    try {
        await service.listen();
        const pipe = /^--(?:tavern|managed)=([a-f0-9]{32})$/.exec(process.argv[2] ?? '');
        if (windows && pipe) {
            control = net.createServer(socket => {
                socket.on('error', () => socket.destroy());
                socket.setTimeout(2000, () => socket.destroy());
                socket.once('data', command => {
                    socket.end();
                    if (command.toString() === 'stop' && !service.active && !service.queue.length) shutdown();
                });
            });
            control.listen('\\\\.\\pipe\\mvu-cpu-' + pipe[1]);
            await once(control, 'listening');
        }
    } catch (err) {
        shutdown();
        console.error('mvu-cpu-server startup failed', err.code ?? err.message);
        process.exitCode = 1;
    }
}

if (import.meta.main) await main();
