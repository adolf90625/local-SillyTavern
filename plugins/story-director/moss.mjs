import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { directAgent, local } from './local.mjs';

let WebSocket;
try { WebSocket = createRequire(import.meta.url)('ws'); } catch { /* Poll without ST's optional ws. */ }

function watch(clientId, progress, finished) {
    if (!WebSocket) return;
    // The socket is advisory. Reconnect the same subscription, never resubmit a graph.
    const delays = [250, 750, 2000];
    let socket, timer, attempt = 0, closed = false;
    function connect() {
        if (closed) return;
        socket = new WebSocket('ws://127.0.0.1:8189/ws?clientId=' + encodeURIComponent(clientId), {
            followRedirects: false, agent: directAgent, handshakeTimeout: 3000, maxPayload: 1024 ** 2,
        });
        socket.on('error', () => {}); // ws follows a connection failure with close.
        socket.once('close', () => {
            if (!closed && attempt < delays.length) timer = setTimeout(connect, delays[attempt++]).unref();
        });
        socket.on('message', (message, binary) => {
            if (closed || binary) return;
            try {
                const { type, data } = JSON.parse(message.toString());
                if (type === 'progress' && Number.isFinite(data.value) && Number.isFinite(data.max)) progress(data);
                if (['execution_success', 'execution_error', 'execution_interrupted'].includes(type)) finished(data.prompt_id);
            } catch { /* History remains authoritative. */ }
        });
    }
    connect();
    return () => {
        closed = true;
        clearTimeout(timer);
        socket.terminate();
    };
}

function promptId(id) {
    if (typeof id !== 'string' || !/^[a-zA-Z0-9_-]{1,100}$/.test(id)) throw new Error('无效的任务编号');
    return id;
}

function safeName(name) {
    return typeof name === 'string' && /^[^\\/:*?"<>|\x00-\x1f]{1,240}$/.test(name) && !name.includes('..');
}

export class Moss {
    constructor({ request = local, subscribe = watch, interval = 1200 } = {}) {
        this.request = (path, options) => request(8189, path, options);
        this.subscribe = subscribe;
        this.interval = interval;
    }

    free(signal) {
        return this.request('/free', { signal, body: { unload_models: true, free_memory: true } });
    }

    async queue(signal) {
        const queue = await this.request('/queue', { signal });
        if (![queue?.queue_running, queue?.queue_pending].every(rows =>
            Array.isArray(rows) && rows.every(row => Array.isArray(row) && typeof row[1] === 'string'))) {
            throw new Error('Invalid MOSS queue');
        }
        return queue;
    }

    async upload(png, signal) {
        const body = new FormData();
        const filename = 'sd-' + randomUUID() + '.png';
        body.append('image', new Blob([png], { type: 'image/png' }), filename);
        body.append('type', 'input');
        const { name, subfolder, type } = await this.request('/upload/image', { body, signal, timeout: 30000 });
        if (name !== filename || subfolder || (type && type !== 'input')) throw new Error('上传文件名异常');
        return name;
    }

    async download(outputs, node, ext, signal) {
        const item = Object.values(outputs[node] ?? {}).flat().find(f =>
            safeName(f?.filename) && f.filename.toLowerCase().endsWith('.' + ext) &&
            !f.subfolder && (!f.type || f.type === 'output'));
        if (!item) throw new Error('未找到工作流输出');
        const query = new URLSearchParams({ filename: item.filename, subfolder: '', type: 'output' });
        return this.request('/view?' + query, { signal, binary: true, timeout: 60000 });
    }

    async cancel(raw) {
        const id = promptId(raw);
        let reply;
        try {
            reply = await this.request('/api/jobs/' + id + '/cancel', { body: {} });
        } catch (e) {
            if (e.status !== 404) throw e;
            const q = await this.request('/queue');
            if (q.queue_pending.some(row => row[1] === id)) {
                await this.request('/queue', { body: { delete: [id] } });
            } else if (q.queue_running.some(row => row[1] === id)) {
                throw new Error('当前 MOSS 不支持按编号中止运行中的任务');
            }
            return;
        }
        if (reply?.cancelled === false) {
            // An unknown ID may still be registering after a timed-out POST.
            const job = await this.request('/api/jobs/' + id);
            if (!['cancelled', 'failed'].includes(job?.status)) throw new Error('MOSS cancellation unconfirmed');
        }
    }

    async run(graph, { signal, progress, checkpoint, resumeId, onCache, onForeign }) {
        signal.throwIfAborted();
        const client = randomUUID();
        let id = resumeId ? promptId(resumeId) : randomUUID();
        const finished = new AbortController();
        const close = resumeId ? null : this.subscribe(client, data => {
            if (!signal.aborted && data.prompt_id === id) progress(data);
        }, completed => {
            if (completed === id) finished.abort();
        });
        try {
            if (!resumeId) {
                checkpoint(id, false);
                // Wait for registration before targeted cancellation. Aborting this POST
                // midway can leave MOSS queuing a new prompt after /cancel returns.
                const reply = await this.request('/prompt', {
                    signal: AbortSignal.timeout(60000), timeout: 60000,
                    body: { prompt: graph, client_id: client, prompt_id: id,
                        extra_data: { extra_pnginfo: { workflow: { extra: { VHS_MetadataImage: false } } } } },
                });
                id = promptId(reply.prompt_id);
                checkpoint(id, true);
                signal.throwIfAborted();
            }
            return await this.wait(id, AbortSignal.any([signal, AbortSignal.timeout(3600000)]), onCache, finished.signal, onForeign);
        } finally {
            close?.();
        }
    }

    async wait(id, signal, onCache, finished, onForeign) {
        let missing = 0;
        for (;;) {
            signal.throwIfAborted();
            const records = await this.request('/history/' + id, { signal }).catch(() => null);
            const history = records?.[id];
            if (history?.status?.status_str === 'error' || history?.status?.completed === false) {
                throw Object.assign(new Error('MOSS 执行失败'), { code: 'MOSS_FAILED' });
            }
            if (history?.outputs && Object.keys(history.outputs).length) {
                const messages = history.status?.messages;
                if (onCache && Array.isArray(messages)) {
                    const event = name => messages.find(m => m?.[0] === name && m[1]?.prompt_id === id)?.[1];
                    const nodes = event('execution_cached')?.nodes;
                    const ms = event('execution_success')?.timestamp - event('execution_start')?.timestamp;
                    if (Array.isArray(nodes)) onCache(new Set(nodes.map(String)), Number.isFinite(ms) && ms >= 0 ? ms : null);
                }
                return history.outputs;
            }
            const [job, queue] = await Promise.all([
                this.request('/api/jobs/' + id, { signal }).catch(error => error?.status === 404 ? {} : null),
                this.queue(signal).catch(() => null),
            ]);
            signal.throwIfAborted();
            if (['failed', 'cancelled'].includes(job?.status)) throw Object.assign(new Error('MOSS 任务已停止'), { code: 'MOSS_FAILED' });
            if (job?.status === 'completed' && job.outputs && Object.keys(job.outputs).length) return job.outputs;
            const rows = queue ? [...queue.queue_running, ...queue.queue_pending] : [];
            if (rows.some(row => row[1] !== id)) onForeign?.();
            const absent = records && typeof records === 'object' && !Array.isArray(records) && !history &&
                queue && job && !job.status && !rows.some(row => row[1] === id);
            if (!absent) missing = 0;
            else if (++missing >= 12) throw new Error('MOSS 已失去任务记录');
            // The websocket can fire just before ComfyUI commits history.
            // Wake once, leave a brief commit window, then resume normal polling.
            const wake = finished ? AbortSignal.any([signal, finished]) : signal;
            try { await sleep(this.interval, undefined, { signal: wake }); }
            catch (error) {
                if (!finished?.aborted || signal.aborted) throw error;
                finished = null;
                await sleep(50, undefined, { signal });
            }
        }
    }
}
