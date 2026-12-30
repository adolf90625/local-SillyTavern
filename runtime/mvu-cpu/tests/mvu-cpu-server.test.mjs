import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import { spawn } from 'node:child_process';
import { randomInt, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { copyFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { MvuServer, spawnInJob } from '../mvu-cpu-server.mjs';

const host = '127.0.0.1';
const model = 'qwen3-4b';
const chat = '/v1/chat/completions';
const messages = text => [{ role: 'user', content: text }];

// A real subprocess owns the ephemeral listener. Never execute the installed
// llama-server, load weights, or contact any production service.
async function mockBackend() {
    const http = await import('node:http');
    const port = Number(process.argv[process.argv.indexOf('--port') + 1]);
    let ready = process.env.MOCK_WAIT !== '1', release, concurrent = 0;
    process.on('disconnect', () => process.exit());
    process.on('message', command => {
        if (command === 'ready') ready = true;
        if (command === 'release') release?.();
    });
    http.createServer(async (req, res) => {
        if (req.url === '/health') {
            process.send({ event: 'health' });
            res.writeHead(ready ? 200 : 503).end(JSON.stringify({ status: ready ? 'ok' : 'loading' }));
            return;
        }
        if (!ready || req.method !== 'POST' || req.url !== '/v1/chat/completions') return res.writeHead(404).end();
        let raw = '';
        for await (const chunk of req) raw += chunk;
        const data = JSON.parse(raw);
        const name = data.messages[0].content;
        process.send({ event: 'chat', name, concurrent: ++concurrent, headers: req.headers, data });
        res.on('close', () => {
            concurrent--;
            process.send({ event: res.writableFinished ? 'finish' : 'abort', name });
        });
        if (name === 'exit') process.exit(2);
        if (name === 'reset') return res.destroy();
        if (name === 'error') return res.writeHead(422, { 'Content-Type': 'application/json' }).end('{"error":"bad tools"}');
        if (data.stream) {
            res.writeHead(200, { 'Content-Type': 'text/event-stream; charset=utf-8' });
            res.write('data: {"text":"一"}\n\n');
            release = () => res.end('data: [DONE]\n\n');
            return;
        }
        const reply = () => res.writeHead(200, { 'Content-Type': 'application/json' })
            .end(JSON.stringify({ object: 'chat.completion', echo: data }));
        if (name === 'hold') release = reply;
        else reply();
    }).listen(port, '127.0.0.1');
}

async function waitFor(condition, timeout = 6000) {
    const until = Date.now() + timeout;
    do {
        const result = await condition();
        if (result) return result;
        await delay(15);
    } while (Date.now() < until);
    assert.fail('Timed out waiting for ' + condition);
}

async function availablePort(except) {
    for (let i = 0; i < 50; i++) {
        const port = randomInt(49152, 65536);
        if (port === except) continue;
        const socket = http.createServer();
        socket.listen(port, host);
        try { await once(socket, 'listening'); }
        catch (err) {
            if (['EADDRINUSE', 'EACCES'].includes(err.code)) continue;
            throw err;
        }
        await new Promise(resolve => socket.close(resolve));
        return port;
    }
    throw new Error('No free high test port');
}

async function fixture(t, { idle = 60000, wait = false, startupMs, unavailable = false } = {}) {
    const port = await availablePort();
    const backend = await availablePort(port);
    const root = await mkdtemp(join(import.meta.dirname, 'run-'));
    const logFile = join(root, 'test.log');
    const launches = [], events = [];
    const env = {
        MVU_CPU_PORT: String(port), MVU_CPU_BACKEND_PORT: String(backend),
        MVU_CPU_MODEL_PATH: 'test model.gguf', MVU_CPU_LLAMA_SERVER: join(root, 'mock.exe'),
        MVU_CPU_IDLE_MS: String(idle),
    };
    const service = new MvuServer({ env, startupMs, logFile, launch(file, args, opts) {
        const child = unavailable && !launches.length
            ? spawn(file, args, opts)
            : spawn(process.execPath, ['--input-type=module', '-e', '(' + mockBackend.toString() + ')()', '--', ...args], {
                ...opts, env: { ...opts.env, MOCK_WAIT: wait ? '1' : '0' }, stdio: ['ignore', 'ignore', 'inherit', 'ipc'],
            });
        child.on('message', event => events.push(event));
        const closed = new Promise(resolve => child.once('close', resolve));
        launches.push({ file, args, opts, child, closed });
        return child;
    } });
    t.after(async () => {
        try {
            await service.close();
            for (const { child, closed } of launches) {
                await closed;
                assert.ok(!child.pid || child.exitCode !== null || child.signalCode !== null);
            }
            assert.equal(service.instance, null);
            assert.equal(service.server.listening, false);
        } finally { await rm(root, { recursive: true, force: true }); }
    });
    await service.listen();
    const send = (path, options) => fetch('http://' + host + ':' + port + path, {
        signal: AbortSignal.timeout(10000), ...options,
    });
    const post = (name, extra = {}, opts = {}) => send(chat, {
        method: 'POST', body: JSON.stringify({ messages: messages(name), ...extra }), ...opts,
    });
    const health = async () => (await send('/health')).json();
    const chats = () => events.filter(event => event.event === 'chat');
    const command = command => launches.at(-1).child.send(command);
    return { service, launches, events, chats, port, backend, logFile, send, post, health, command };
}

test('production defaults and invalid port or idle overrides', () => {
    const s = new MvuServer({ env: {} });
    assert.equal(s.port, 18120);
    assert.equal(s.backendPort, 18121);
    assert.equal(s.idleMs, 1200000);
    assert.equal(s.ctxSize, 16384);
    assert.match(s.executable, /llama-server\.exe$/);
    assert.equal(s.modelPath, join('models', 'Qwen3-4B.Q4_K_M.gguf'));
    const custom = new MvuServer({ env: { LOCAL_MODELS_DIR: 'weights', LLAMA_SERVER_BIN: 'engine.exe' } });
    assert.equal(custom.modelPath, join('weights', 'Qwen3-4B.Q4_K_M.gguf'));
    assert.equal(custom.executable, 'engine.exe');
    for (const env of [{ MVU_CPU_PORT: '18121' }, { MVU_CPU_BACKEND_PORT: '65536' },
        { MVU_CPU_PORT: 'NaN' }, { MVU_CPU_IDLE_MS: '-1' }]) assert.throws(() => new MvuServer({ env }));
});

test('health and OpenAI model discovery, including aliases, never warm the backend', async t => {
    const { service, launches, port, backend, health, send } = await fixture(t);
    assert.equal(service.server.address().address, host);
    assert.deepEqual(await health(), {
        ok: true, service: 'mvu-cpu-server', port, backendPort: backend, model,
        backendState: 'idle', backendPid: null, inFlight: 0, queueLength: 0, vramMb: 0,
        assetsOk: false, missingAssets: ['executable', 'model'], backendPortOccupied: false,
    });
    const list = await (await send('/v1/models')).json();
    assert.equal(list.object, 'list');
    assert.equal(list.data[0].object, 'model');
    assert.equal(list.data[0].id, model);
    assert.deepEqual(await (await send('/models?alias=mvu')).json(), list);
    for (const id of [model, 'qwen3:4b', 'mvu-cpu', 'Qwen3-4B.Q4_K_M.gguf']) {
        assert.deepEqual(await (await send('/v1/models/' + id)).json(), list.data[0]);
    }
    assert.equal((await send('/v1/models/unknown')).status, 404);
    assert.equal((await send('/shutdown', { method: 'POST' })).status, 404);
    assert.equal(launches.length, 0);
});

test('idle health rechecks assets and port without warming or contacting another listener', async t => {
    const { service, health, backend, launches } = await fixture(t);
    service.executable = process.execPath;
    service.modelPath = service.logFile + '.gguf';
    assert.deepEqual((await health()).missingAssets, ['model']);
    await writeFile(service.modelPath, 'fixture');
    const states = await Promise.all(Array.from({ length: 12 }, health));
    assert.ok(states.every(s => s.ok && s.assetsOk && !s.missingAssets.length && !s.backendPortOccupied));
    let connections = 0;
    const other = net.createServer(socket => { connections++; socket.destroy(); });
    other.listen(backend, host);
    await once(other, 'listening');
    try {
        const state = await health();
        assert.equal(state.backendState, 'idle');
        assert.equal(state.backendPortOccupied, true);
        assert.equal(state.ok, true);
        assert.equal(connections, 0);
    } finally { await new Promise(resolve => other.close(resolve)); }
    assert.equal((await health()).backendPortOccupied, false);
    assert.equal(launches.length, 0);
});

test('CORS accepts ST loopback origins only, preflight does not spawn', async t => {
    const { send, launches } = await fixture(t);
    for (const origin of ['http://127.0.0.1:8000', 'http://localhost:8000']) {
        const preflight = await send(chat, { method: 'OPTIONS', headers: { origin,
            'Access-Control-Request-Headers': 'authorization, content-type, x-custom' } });
        assert.equal(preflight.status, 204);
        assert.equal(preflight.headers.get('access-control-allow-origin'), origin);
        assert.match(preflight.headers.get('access-control-allow-methods'), /POST/);
        assert.match(preflight.headers.get('access-control-allow-headers'), /authorization/);
        assert.equal((await send('/health', { headers: { origin } })).headers.get('access-control-allow-origin'), origin);
    }
    for (const origin of ['null', 'http://localhost:8001', 'https://localhost:8000',
        'http://127.0.0.1:8000.evil', 'http://remote.example:8000']) {
        const res = await send(chat, { method: 'POST', headers: { origin } });
        assert.equal(res.status, 403);
        assert.equal(res.headers.get('access-control-allow-origin'), null);
    }
    assert.equal(launches.length, 0);
});

test('bad JSON, missing messages, invalid limits and oversized bodies fail before queueing', async t => {
    const { send, post, launches } = await fixture(t);
    for (const body of ['[', 'null', '{}', '{"messages":[]}']) {
        assert.equal((await send(chat, { method: 'POST', body })).status, 400);
    }
    for (const limit of [-1, 0, 1.5, 'unlimited']) assert.equal((await post('bad', { max_tokens: limit })).status, 400);
    assert.equal((await post('bad', { stream: 'true' })).status, 400);
    assert.equal((await post('a'.repeat(4 * 1024 ** 2))).status, 413);
    assert.equal(launches.length, 0);
});

test('lazy CPU-only launch, wait for readiness and preserve schema, tools and caller token budget', async t => {
    const { launches, events, chats, post, command, backend, health } = await fixture(t, { wait: true });
    const format = { type: 'json_schema', json_schema: { name: 'patch', strict: true,
        schema: { type: 'array', items: { type: 'object', required: ['op', 'path'],
            properties: { op: { enum: ['replace', 'add'] }, path: { type: 'string' } } } } } };
    const tools = [{ type: 'function', function: { name: 'patch', parameters: { type: 'object' } } }];
    const tool_choice = { type: 'function', function: { name: 'patch' } };
    const fields = { stream: false, max_tokens: 1024, response_format: format, tools, tool_choice, temperature: 0.2, top_p: 0.9 };
    const pending = post('patch', { ...fields, model: 'wrong', max_completion_tokens: 4096, n_predict: 8192,
        chat_completion_source: 'custom', custom_url: 'secret', reverse_proxy: 'secret', api_key: '<TEST_VALUE>',
        include_reasoning: true, custom_include_body: 'private' },
    { headers: { authorization: 'Bearer <TEST_VALUE>', cookie: '<TEST_VALUE>', origin: 'http://localhost:8000' } });
    await waitFor(() => events.some(e => e.event === 'health'));
    const state = await health();
    assert.equal(state.backendState, 'starting');
    assert.equal(state.backendPortOccupied, true);
    assert.equal(state.backendPid, launches[0].child.pid);
    assert.equal(state.inFlight, 1);
    assert.equal(chats().length, 0);
    const { file, args, opts } = launches[0];
    assert.match(file, /mock\.exe$/);
    assert.deepEqual(args, ['--model', 'test model.gguf', '--alias', model, '--host', host, '--port', String(backend),
        '--device', 'none', '--gpu-layers', '0', '--no-kv-offload', '--no-op-offload', '--fit', 'off',
        '--ctx-size', '16384', '--parallel', '1', '--threads', '8', '--reasoning', 'off', '--no-webui']);
    assert.equal(opts.env.CUDA_VISIBLE_DEVICES, '-1');
    assert.equal(opts.windowsHide, true);
    command('ready');
    const res = await pending;
    assert.equal(res.status, 200);
    assert.equal(res.headers.get('access-control-allow-origin'), 'http://localhost:8000');
    assert.deepEqual((await res.json()).echo, { model, messages: messages('patch'), ...fields });
    const { headers } = chats()[0];
    assert.equal(headers.authorization, undefined);
    assert.equal(headers.cookie, undefined);
    assert.equal(headers.origin, undefined);
    assert.equal((await health()).backendState, 'ready');
});

test('token precedence, conversion, defaults and ceiling apply to every json_object request', async t => {
    const { post, launches } = await fixture(t);
    for (const [tokens, expected] of [
        [{ max_tokens: 512, max_completion_tokens: 4096 }, 512],
        [{ max_completion_tokens: 777 }, 777], [{ max_completion_tokens: 4096 }, 2048],
        [{ max_tokens: 8192 }, 2048], [{ max_tokens: 1 }, 1], [{}, 2048],
    ]) {
        const response_format = { type: 'json_object' };
        const { echo } = await (await post('tokens', { ...tokens, response_format })).json();
        assert.equal(echo.max_tokens, expected);
        assert.ok(!('max_completion_tokens' in echo));
        assert.deepEqual(echo.response_format, response_format);
    }
    assert.equal(launches.length, 1);
});

test('single-flight FIFO includes cold start, exposes queue depth and survives idle deadline during work', async t => {
    const { post, health, chats, launches, command } = await fixture(t, { idle: 250, wait: true });
    const a = post('hold');
    await waitFor(async () => (await health()).backendState === 'starting');
    const b = post('second');
    await waitFor(async () => (await health()).queueLength === 1);
    const c = post('third');
    await waitFor(async () => (await health()).queueLength === 2);
    command('ready');
    await waitFor(() => chats().length);
    await delay(320);
    assert.deepEqual(chats().map(c => c.name), ['hold']);
    assert.equal((await health()).inFlight, 1);
    command('release');
    const replies = await Promise.all([a, b, c].map(async r => (await (await r).json()).echo.messages[0].content));
    assert.deepEqual(replies, ['hold', 'second', 'third']);
    assert.deepEqual(chats().map(c => c.name), replies);
    assert.ok(chats().every(c => c.concurrent === 1));
    assert.equal(launches.length, 1);
    assert.equal((await health()).queueLength, 0);
});

test('SSE forwards the first frame before completion and holds the slot through [DONE]', async t => {
    const { post, command, chats, health } = await fixture(t);
    const res = await post('stream', { stream: true, stream_options: { include_usage: true } });
    assert.match(res.headers.get('content-type'), /^text\/event-stream/);
    const reader = res.body.getReader();
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: {"text":"一"}\n\n');
    const next = post('next');
    await waitFor(async () => (await health()).queueLength === 1);
    assert.equal(chats().length, 1);
    assert.deepEqual(chats()[0].data.stream_options, { include_usage: true });
    command('release');
    assert.equal(Buffer.from((await reader.read()).value).toString(), 'data: [DONE]\n\n');
    assert.equal((await reader.read()).done, true);
    assert.equal((await next).status, 200);
});

test('client abort removes queued work and cancels an active non-streaming upstream', async t => {
    const { post, events, health, chats } = await fixture(t);
    const running = new AbortController(), queued = new AbortController();
    const first = post('hold', {}, { signal: running.signal });
    await waitFor(() => chats().length);
    const second = post('skip', {}, { signal: queued.signal });
    await waitFor(async () => (await health()).queueLength === 1);
    queued.abort();
    await assert.rejects(second, { name: 'AbortError' });
    await waitFor(async () => (await health()).queueLength === 0);
    running.abort();
    await assert.rejects(first, { name: 'AbortError' });
    await waitFor(() => events.some(e => e.event === 'abort' && e.name === 'hold'));
    assert.equal((await post('recovered')).status, 200);
    assert.deepEqual(chats().map(c => c.name), ['hold', 'recovered']);
});

test('cancelling a streaming body closes the upstream socket and releases the queue', async t => {
    const { post, events, health } = await fixture(t);
    const stream = await post('stream', { stream: true });
    await stream.body.cancel();
    await waitFor(() => events.some(e => e.event === 'abort' && e.name === 'stream'));
    await waitFor(async () => (await health()).inFlight === 0);
    assert.equal((await post('next')).status, 200);
});

test('disconnect while loading reaps the unready backend before starting the next request', async t => {
    const { post, launches, events, health, command, chats } = await fixture(t, { wait: true });
    const client = new AbortController();
    const loading = post('abandoned', {}, { signal: client.signal });
    await waitFor(() => events.some(e => e.event === 'health'));
    const next = post('after-abort');
    await waitFor(async () => (await health()).queueLength === 1);
    client.abort();
    await assert.rejects(loading, { name: 'AbortError' });
    await launches[0].closed;
    await waitFor(() => launches.length === 2);
    command('ready');
    assert.equal((await next).status, 200);
    assert.deepEqual(chats().map(c => c.name), ['after-abort']);
});

test('idle teardown frees the child, then the next request starts a fresh one', async t => {
    const { post, launches, health } = await fixture(t, { idle: 120 });
    assert.equal((await post('first')).status, 200);
    await waitFor(async () => (await health()).backendState === 'idle');
    assert.equal((await health()).backendPid, null);
    await launches[0].closed;
    assert.equal((await post('second')).status, 200);
    assert.equal(launches.length, 2);
});

test('an occupied backend cannot be probed, adopted or killed, and a freed port recovers', async t => {
    const { post, backend, launches } = await fixture(t);
    let requests = 0;
    const foreign = http.createServer((req, res) => {
        requests++;
        res.end('{"status":"ok"}');
    });
    foreign.listen(backend, host);
    await once(foreign, 'listening');
    try {
        const response = await post('private');
        assert.equal(response.status, 503);
        const { error } = await response.json();
        assert.equal(error.code, 'backend_port_busy');
        assert.match(error.message, new RegExp(String(backend)));
        assert.equal(requests, 0);
        assert.equal(launches.length, 0);
        assert.equal(foreign.listening, true);
    } finally { await new Promise(resolve => foreign.close(resolve)); }
    assert.equal((await post('retry')).status, 200);
});

test('HTTP errors pass through and a socket reset does not stall subsequent work', async t => {
    const { post } = await fixture(t);
    const rejected = await post('error');
    assert.equal(rejected.status, 422);
    assert.deepEqual(await rejected.json(), { error: 'bad tools' });
    assert.equal((await post('reset')).status, 502);
    assert.equal((await post('next')).status, 200);
});

test('failed spawn and an unexpected process exit recover on the next request', async t => {
    const { post, health, launches } = await fixture(t, { unavailable: true });
    assert.equal((await post('failure')).status, 502);
    assert.equal((await health()).backendState, 'idle');
    assert.equal((await post('exit')).status, 502);
    await waitFor(async () => (await health()).backendPid === null);
    assert.equal((await post('restart')).status, 200);
    assert.equal(launches.length, 3);
});

test('startup timeout reaps the unready child and resets queue state', async t => {
    const { post, chats, health } = await fixture(t, { wait: true, startupMs: 450 });
    assert.equal((await post('late')).status, 504);
    assert.equal(chats().length, 0);
    const state = await health();
    assert.equal(state.backendState, 'idle');
    assert.equal(state.inFlight, 0);
});

test('shutdown while starting cancels the queue and reaps its one managed child', async t => {
    const { service, post, launches, health } = await fixture(t, { wait: true });
    const pending = post('start').catch(() => null);
    await waitFor(async () => (await health()).backendState === 'starting');
    const next = post('waiting').catch(() => null);
    await waitFor(async () => (await health()).queueLength === 1);
    await service.close();
    await Promise.all([pending, next, launches[0].closed]);
    assert.equal(launches.length, 1);
    assert.equal(service.instance, null);
    assert.equal(service.queue.length, 0);
});

test('2 MiB log rotation is bounded and never stores headers, prompt text or body keys', async t => {
    const { post, logFile } = await fixture(t);
    await writeFile(logFile, Buffer.alloc(2 * 1024 ** 2, 32));
    await writeFile(logFile + '.1', 'old');
    const res = await post('private story', { api_key: '<TEST_VALUE>' }, { headers: { authorization: 'Bearer <TEST_VALUE>' } });
    await res.text();
    const log = await readFile(logFile, 'utf8');
    assert.match(log, /backend ready/);
    assert.doesNotMatch(log, /private|Bearer|api_key|TEST_VALUE/);
    assert.equal((await readFile(logFile + '.1')).length, 2 * 1024 ** 2);
    assert.ok(log.length < 4096);
});

function didExit(pid) {
    try { process.kill(pid, 0); return false; }
    catch (error) { if (error.code === 'ESRCH') return true; throw error; }
}

// Register native tests only where supported. The verifier rejects any skipped test.
if (process.platform === 'win32') {
    test('Windows job reports the backend PID and releases it on normal pipe close', async t => {
        const job = spawnInJob(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'],
            { windowsHide: true, env: process.env });
        t.after(() => { if (job.exitCode === null) job.kill(); });
        const pid = await waitFor(() => job.backendPid);
        assert.notEqual(pid, job.pid);
        assert.equal(didExit(pid), false);
        job.stdin.end();
        await waitFor(() => job.exitCode === 0 && didExit(pid));
    });

    test('Windows job reaps a mock backend even when the Node parent is hard-killed', async t => {
        const entry = new URL('../mvu-cpu-server.mjs', import.meta.url).href;
        const parent = spawn(process.execPath, ['--input-type=module', '-e', [
            'import { spawnInJob } from ' + JSON.stringify(entry) + ';',
            'const job = spawnInJob(process.execPath, ["-e", "setTimeout(() => {}, 15000)"],',
            '    { windowsHide: true, env: process.env });',
            'job.stdout.on("data", () => { if (job.backendPid) process.send([job.pid, job.backendPid]); });',
        ].join('\n')], { windowsHide: true, stdio: ['ignore', 'ignore', 'inherit', 'ipc'] });
        t.after(() => { if (parent.exitCode === null && parent.signalCode === null) parent.kill(); });
        const [[supervisor, pid]] = await once(parent, 'message', { signal: AbortSignal.timeout(8000) });
        assert.equal(didExit(pid), false);
        parent.kill('SIGKILL');
        await waitFor(() => didExit(supervisor) && didExit(pid));
    });

    test('Windows backend ownership uses the real listener PID and survives supervisor failure', async t => {
        const { service, post, health, backend } = await fixture(t);
        // No installed binary or weights. Let the normal Windows owner check
        // distinguish the ephemeral HTTP listener from the job supervisor.
        service.launch = (_file, _args, options) => spawnInJob(process.execPath, ['-e',
            'require("node:http").createServer((req,res) => {' +
            'res.setHeader("content-type","application/json");' +
            'res.end(JSON.stringify({status:"ok",pid:process.pid}));' +
            '}).listen(' + backend + ',"127.0.0.1");setTimeout(()=>process.exit(),15000);',
        ], options);
        const res = await post('mock');
        assert.equal(res.status, 200);
        const { pid } = await res.json();
        assert.equal((await health()).backendPid, pid);
        assert.notEqual(pid, service.instance.child.pid);
        service.instance.child.kill('SIGKILL');
        await waitFor(() => !service.instance && didExit(pid));
        assert.equal((await health()).backendPortOccupied, false);
    });

    test('Windows launcher control shuts down only its own wrapper via the private pipe', async t => {
        const port = await availablePort(), backendPort = await availablePort(port);
        const root = await mkdtemp(join(import.meta.dirname, 'run-'));
        const entry = join(root, 'mvu-cpu-server.mjs');
        const token = randomUUID().replaceAll('-', '');
        await copyFile(new URL('../mvu-cpu-server.mjs', import.meta.url), entry);
        const child = spawn(process.execPath, [entry, '--tavern=' + token], {
            windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
            env: { ...process.env, MVU_CPU_PORT: port, MVU_CPU_BACKEND_PORT: backendPort },
        });
        const closed = new Promise(resolve => child.once('close', resolve));
        t.after(async () => {
            if (child.exitCode === null && child.signalCode === null) child.kill();
            await closed;
            await rm(root, { recursive: true, force: true });
        });
        const url = 'http://' + host + ':' + port + '/health';
        const state = await waitFor(() => fetch(url, { signal: AbortSignal.timeout(500) })
            .then(r => r.json()).catch(() => null));
        assert.equal(state.backendPort, backendPort);
        assert.equal(state.backendState, 'idle');
        const socket = net.createConnection('\\\\.\\pipe\\mvu-cpu-' + token);
        await once(socket, 'connect');
        socket.end('stop');
        await waitFor(() => child.exitCode !== null);
        assert.equal(await closed, 0);
        assert.match(await readFile(join(root, 'mvu-cpu-server.log'), 'utf8'), /stopped/);
    });
}
