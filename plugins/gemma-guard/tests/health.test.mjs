import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { once } from 'node:events';
import { init, exit } from '../index.mjs';
import { MODEL } from '../../../extensions/p22-guard/contract.js';

async function fixture(t) {
    let calls = 0;
    const payload = {
        stage: 'P3.5', full: true, proxyOnline: true, loaded: true, model: MODEL, state: 'online',
        ready: true, ok: true, busy: false, proxyBusy: false, draining: false, reason: null,
        storageAvailable: true, recoveryRequired: false, ledgerState: 'ready', acceptingRequests: true,
        debug: 'hidden', instanceId: 'private',
    };
    const server = http.createServer((req, res) => {
        calls++;
        assert.equal(req.url, '/health');
        assert.equal(req.headers.cookie, undefined);
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify(payload));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(async () => { await exit(); await new Promise(resolve => server.close(resolve)); });
    let route;
    await init({ all(url, callback) { assert.equal(url, '/health'); route = callback; } }, { port: server.address().port });
    const probe = async (url = '/health', method = 'GET') => {
        const reply = {
            set() { return this; }, status(code) { this.code = code; return this; },
            json(body) { this.data = body; }, end() {},
        };
        await route({ url, method, headers: { cookie: '<TEST_VALUE>' } }, reply);
        return reply;
    };
    return { probe, payload, calls: () => calls };
}

test('only a fixed GET may probe, concurrent polls share a request and private fields stay local', async t => {
    const { probe, calls } = await fixture(t);
    assert.equal((await probe('/health?target=other')).code, 400);
    assert.equal((await probe('/health', 'POST')).code, 405);
    assert.equal(calls(), 0);
    const replies = await Promise.all([probe(), probe()]);
    assert.equal(calls(), 1);
    for (const { code, data } of replies) {
        assert.equal(code, 200);
        assert.equal(data.ready, true);
        assert.equal(data.model, MODEL);
        assert.equal(data.instanceId, undefined);
        assert.equal(data.debug, undefined);
    }
});

test('recovery, storage faults and malformed health never advertise readiness', async t => {
    const { payload, probe } = await fixture(t);
    for (const [field, value, expected] of [
        ['recoveryRequired', true, 'recovering'], ['ledgerState', 'capacity', 'ledger-unavailable'],
        ['draining', true, 'draining'], ['model', 'other', 'unconfirmed'], ['debug', 'x'.repeat(9000), 'unconfirmed'],
    ]) {
        const before = payload[field];
        payload[field] = value;
        const { data } = await probe();
        assert.equal(data.state, expected);
        assert.equal(data.ready, false);
        assert.equal(data.acceptingRequests, false);
        payload[field] = before;
    }
});
