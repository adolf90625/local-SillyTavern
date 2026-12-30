import assert from 'node:assert/strict';
import { once } from 'node:events';
import http from 'node:http';
import test from 'node:test';
import { createRequire } from 'node:module';
const { WebSocketServer } = createRequire(import.meta.url)('ws');

// Reject any accidental use of the global agent. Dedicated agents must still use real sockets.
class StrictAgent extends http.Agent {
    addRequest() { throw new Error('Loopback blocked by the global agent'); }
}
import { local, ownsPlannerPort } from '../local.mjs';
import { Moss } from '../moss.mjs';

async function loopback(t) {
    const server = http.createServer((req, res) => {
        res.end(JSON.stringify({ path: req.url, method: req.method, connection: req.headers.connection }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const previous = http.globalAgent;
    t.after(() => {
        http.globalAgent = previous;
        server.close();
    });
    http.globalAgent = new StrictAgent();
    assert.throws(() => http.globalAgent.addRequest(), /blocked/);

    // Only redirect the destination port. Node still selects the agent and opens the socket.
    const request = http.request;
    const ports = [];
    t.mock.method(http, 'request', (options, ...args) => {
        assert.equal(options.host, '127.0.0.1');
        ports.push(Number(options.port));
        return request({ ...options, port: server.address().port }, ...args);
    });
    return { server, ports };
}

test('local HTTP reaches all four allowed ports under a strict global request agent', async t => {
    const { ports } = await loopback(t);
    const allowed = [8189, 8097, 18098, 18119];
    for (const port of allowed) {
        assert.deepEqual(await local(port, '/health'), { path: '/health', method: 'GET', connection: 'close' });
    }
    assert.deepEqual(ports, allowed);
    assert.deepEqual(await local(18119, '/v1/chat/completions', { body: {} }),
        { path: '/v1/chat/completions', method: 'POST', connection: 'close' });
});

test('MOSS progress survives the same global agent during the WebSocket handshake', { timeout: 4000 }, async t => {
    const { server, ports } = await loopback(t);
    const ws = new WebSocketServer({ server, path: '/ws' });
    t.after(() => ws.close());
    const data = { value: 1, max: 2 };
    ws.on('connection', socket => socket.send(JSON.stringify({ type: 'progress', data })));
    const progress = new Promise(resolve => {
        const close = new Moss().subscribe('test', resolve, () => {});
        t.after(close);
    });
    assert.deepEqual(await progress, data);
    assert.deepEqual(ports, [8189]);
});

test('check the actual connected socket before sending a bearer token and story', async t => {
    const { server } = await loopback(t);
    const requests = [];
    server.on('request', req => requests.push(req.headers.authorization));
    const options = { apiKey: '<TEST_VALUE>', body: { story: 'fixture' } };
    await assert.rejects(local(18119, '/v1/chat/completions', { ...options,
        verifySocket: () => { throw new Error('foreign'); },
    }), /foreign/);
    assert.deepEqual(requests, []);
    await local(18119, '/v1/chat/completions', { ...options, verifySocket: port => assert.ok(port > 0) });
    assert.deepEqual(requests, ['Bearer <TEST_VALUE>']);
});

test('listener and connected socket must have the exact expected PID', async () => {
    const run = async () => ({ stdout: [
        'TCP  127.0.0.1:18119  0.0.0.0:0  LISTENING  1234',
        'TCP  127.0.0.1:18119  127.0.0.1:59990  ESTABLISHED  4321',
    ].join('\r\n') });
    assert.equal(await ownsPlannerPort(1234, undefined, undefined, run), process.platform === 'win32');
    assert.equal(await ownsPlannerPort(4321, undefined, undefined, run), false);
    assert.equal(await ownsPlannerPort(1234, undefined, 59990, run), false);
    assert.equal(await ownsPlannerPort(1234, undefined, 59991, run), false);
});

test('a lost MOSS socket reuses the original client ID without a second submission', { timeout: 5000 }, async t => {
    const { server, ports } = await loopback(t);
    const ws = new WebSocketServer({ server, path: '/ws' });
    t.after(() => ws.close());
    const urls = [];
    ws.on('connection', (socket, req) => {
        urls.push(req.url);
        if (urls.length === 1) return socket.terminate();
        socket.send(JSON.stringify({ type: 'progress', data: { value: 2, max: 3 } }));
    });
    const progress = await new Promise(resolve => {
        const close = new Moss().subscribe('same-id', resolve, () => {});
        t.after(close);
    });
    assert.deepEqual(progress, { value: 2, max: 3 });
    assert.deepEqual(urls, ['/ws?clientId=same-id', '/ws?clientId=same-id']);
    assert.deepEqual(ports, [8189, 8189]);
});
