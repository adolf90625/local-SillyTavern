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

const recovering = { ledgerState: 'recovering', recoveryRequired: true };

test('healthy ledgers preserve engine state and only accept fresh requests when idle', async t => {
    const { payload, probe } = await fixture(t);
    for (const ledger of [{ ledgerState: 'ready', recoveryRequired: false }, recovering]) {
        for (const [state, loaded, reason] of [
            ['online', true, null], ['busy', true, null], ['unloaded', false, null],
            ['engine-offline', null, 'refused'], ['model-mismatch', true, null], ['unconfirmed', null, 'timeout'],
        ]) {
            const ready = state === 'online' || state === 'busy';
            const acceptingRequests = state === 'online';
            Object.assign(payload, ledger, { state, loaded, reason, ready, ok: ready, busy: state === 'busy',
                model: ready ? MODEL : null, acceptingRequests });
            const { code, data } = await probe();
            assert.equal(code, 200);
            assert.equal(data.state, state);
            assert.equal(data.reason, reason);
            assert.equal(data.ok, ready);
            assert.equal(data.ready, ready);
            assert.equal(data.acceptingRequests, acceptingRequests);
            assert.equal(data.ledgerState, ledger.ledgerState);
            assert.equal(data.recoveryRequired, ledger.recoveryRequired);
        }
    }
});

test('draining and ledger faults take priority over recovery and engine readiness', async t => {
    const { payload, probe } = await fixture(t);
    const original = { ...payload };
    const faults = ['capacity', 'storage_unavailable', 'clock_unavailable', 'ledger_corrupt',
        'commit_indeterminate', 'initialization_failed'];
    for (const [flags, state, reason] of [
        ...faults.map(ledgerState => [{ ledgerState, recoveryRequired: true }, 'ledger-unavailable', ledgerState]),
        [{ storageAvailable: false, recoveryRequired: true }, 'ledger-unavailable', 'storage_unavailable'],
        [{ ledgerState: 'initialization_failed', storageAvailable: false, recoveryRequired: true },
            'ledger-unavailable', 'storage_unavailable'],
        [{ draining: true }, 'draining', 'shutdown'],
        [{ draining: true, ledgerState: 'capacity', storageAvailable: false }, 'draining', 'shutdown'],
    ]) {
        Object.assign(payload, original, flags);
        const { code, data } = await probe();
        assert.equal(code, 200);
        assert.equal(data.state, state);
        assert.equal(data.reason, reason);
        assert.equal(data.ready, false);
        assert.equal(data.acceptingRequests, false);
    }
});

test('contradictory recovery flags and malformed or oversized probes fail closed', async t => {
    const { payload, probe } = await fixture(t);
    const original = { ...payload };
    for (const overrides of [
        { recoveryRequired: true }, { ledgerState: 'recovering' }, { model: 'other' },
        { ...recovering, model: 'other' }, { ...recovering, acceptingRequests: false },
        { ...recovering, debug: 'x'.repeat(9000) },
    ]) {
        Object.assign(payload, original, overrides);
        const { code, data } = await probe();
        assert.equal(code, 502);
        assert.equal(data.state, 'unconfirmed');
        assert.equal(data.ready, false);
        assert.equal(data.acceptingRequests, false);
    }
});
