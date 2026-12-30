import http from 'node:http';
import net from 'node:net';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import path from 'node:path';

const ports = [8189, 8097, 18098, 18119];
const host = '127.0.0.1';
// Disabling the agent makes Node reconstruct ST's global agent without its whitelist.
export const directAgent = new http.Agent({ keepAlive: false });

/**
 * Numeric endpoints avoid localized state names. A peer port selects the
 * server end of a connected socket before writing any HTTP headers or body.
 * @param {number} pid
 * @param {AbortSignal} signal
 * @param {number} [peerPort]
 * @param {Function} [run]
 * @returns {Promise<boolean>}
 */
export async function ownsPlannerPort(pid, signal, peerPort, run = promisify(execFile)) {
    if (!Number.isSafeInteger(pid) || pid <= 0 || process.platform !== 'win32') return false;
    const { stdout } = await run(path.join(process.env.SystemRoot, 'System32', 'netstat.exe'),
        ['-ano', '-p', 'TCP'], { signal, timeout: 2000, windowsHide: true });
    const remote = peerPort == null ? '0.0.0.0:0' : host + ':' + peerPort;
    const rows = stdout.trim().split(/\r?\n/).map(line => line.trim().split(/\s+/))
        .filter(row => row[0] === 'TCP' && row[1] === host + ':18119' && row[2] === remote);
    return rows.length === 1 && Number(rows[0].at(-1)) === pid;
}

export function listening(port, signal) {
    if (!ports.includes(port)) throw new Error('端口不在白名单中');
    return new Promise(resolve => {
        const socket = net.createConnection({ host, port, signal });
        const done = open => { socket.destroy(); resolve(open); };
        socket.once('connect', () => done(true));
        // Only a successful connection proves that a listener exists.
        socket.once('error', e => done(e.code === 'ECONNREFUSED' ? false : null));
        socket.setTimeout(1300, () => done(null));
    });
}

// Direct TCP only. No global proxy agent, redirect handling, or forwarded headers.
export async function local(port, path, { signal, body, timeout = 10000, binary = false, allowError = false,
    apiKey, verifySocket } = {}) {
    if (!ports.includes(port) || !/^\/(?!\/)/.test(path)) throw new Error('地址不在白名单中');
    const deadline = AbortSignal.timeout(timeout);
    signal = signal ? AbortSignal.any([signal, deadline]) : deadline;
    signal.throwIfAborted();
    const headers = {};
    if (apiKey && port === 18119) headers.Authorization = 'Bearer ' + apiKey;
    let data;
    if (body !== undefined) {
        const form = body instanceof FormData;
        const response = form ? new Response(body) : Response.json(body);
        data = Buffer.from(await response.arrayBuffer());
        headers['Content-Type'] = response.headers.get('content-type');
        headers['Content-Length'] = data.length;
    }
    const res = await new Promise((resolve, reject) => {
        const req = http.request({ host, port, path, method: data ? 'POST' : 'GET',
            headers, agent: directAgent, signal }, resolve);
        req.on('error', reject);
        if (!verifySocket) return req.end(data);
        req.once('socket', socket => {
            const send = async () => {
                try {
                    await verifySocket(socket.localPort, signal);
                    signal.throwIfAborted();
                    req.end(data);
                } catch (error) {
                    req.destroy(error);
                }
            };
            if (socket.connecting) socket.once('connect', send);
            else send();
        });
    });
    if (!allowError && (res.statusCode < 200 || res.statusCode >= 300)) {
        res.destroy();
        throw Object.assign(new Error('本地服务请求失败'), { status: res.statusCode });
    }
    const chunks = [];
    let size = 0;
    for await (const chunk of res) {
        size += chunk.length;
        if (size > (binary ? 256 : 16) * 1024 ** 2) throw new Error('本地服务响应过大');
        chunks.push(chunk);
    }
    signal.throwIfAborted();
    const buffer = Buffer.concat(chunks);
    if (binary) return buffer;
    return size ? JSON.parse(buffer.toString()) : {};
}
