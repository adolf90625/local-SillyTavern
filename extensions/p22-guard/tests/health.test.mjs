import assert from 'node:assert/strict';
import { registerHooks } from 'node:module';
import test from 'node:test';
import { healthStatus, MODEL, readSmallJson, TARGET } from '../contract.js';

const online = {
    state: 'online', ok: true, ready: true, proxyOnline: true, loaded: true, model: MODEL, reason: null,
    busy: false, proxyBusy: false, draining: false, acceptingRequests: true, storageAvailable: true,
    ledgerState: 'ready', recoveryRequired: false,
};
const recovering = { ...online, ledgerState: 'recovering', recoveryRequired: true };

test('recovery preserves engine status and accepts new requests only when online and idle', () => {
    for (const ledger of [online, recovering]) {
        const offline = { ...ledger, ok: false, ready: false, acceptingRequests: false, model: null };
        for (const input of [
            ledger,
            { ...ledger, state: 'busy', busy: true, acceptingRequests: false },
            { ...offline, state: 'unloaded', loaded: false },
            { ...offline, state: 'engine-offline', loaded: null, reason: 'refused' },
            { ...offline, state: 'model-mismatch' },
            { ...offline, state: 'unconfirmed', loaded: null, reason: 'timeout' },
        ]) {
            const result = healthStatus(input, 200);
            assert.equal(result.state, input.state);
            assert.equal(result.acceptingRequests, input.acceptingRequests);
            assert.equal(result.ledgerState, ledger.ledgerState);
            assert.equal(result.recoveryRequired, ledger.recoveryRequired);
            assert.equal(result.busy, input.busy);
            if (!input.ready) assert.equal(result.reason, input.reason);
        }
    }
});

test('draining and ledger faults always block sends and retain the highest priority reason', () => {
    const faults = ['capacity', 'storage_unavailable', 'clock_unavailable', 'ledger_corrupt',
        'commit_indeterminate', 'initialization_failed'];
    for (const [flags, state, reason] of [
        ...faults.map(ledgerState => [{ ledgerState }, 'ledger-unavailable', ledgerState]),
        [{ ledgerState: 'ready', storageAvailable: false }, 'ledger-unavailable', 'storage_unavailable'],
        [{ ledgerState: 'initialization_failed', storageAvailable: false }, 'ledger-unavailable', 'storage_unavailable'],
        [{ draining: true }, 'draining', 'shutdown'],
        [{ draining: true, ledgerState: 'capacity', storageAvailable: false }, 'draining', 'shutdown'],
    ]) {
        const result = healthStatus({ ...recovering, ...flags }, 200);
        assert.equal(result.state, state);
        assert.equal(result.reason, reason);
        assert.equal(result.acceptingRequests, false);
    }
});

test('contradictory recovery flags and malformed probes fail closed', async () => {
    for (const input of [
        { ...online, recoveryRequired: true }, { ...recovering, recoveryRequired: false },
        { ...online, model: 'other' }, { ...recovering, model: 'other' }, { ...recovering, busy: true },
    ]) {
        const result = healthStatus(input, 200);
        assert.equal(result.state, 'unconfirmed');
        assert.equal(result.acceptingRequests, false);
        assert.equal(result.ledgerState, input.ledgerState);
        assert.equal(result.recoveryRequired, input.recoveryRequired);
    }
    await assert.rejects(readSmallJson(Response.json({ ...recovering, extra: 'x'.repeat(8192) })), /invalid-envelope/);
});

test('only confirmed refusal identifies an offline proxy and timeouts never allow sends', () => {
    const unknown = { state: 'unconfirmed', acceptingRequests: false };
    const refused = { state: 'proxy-offline', proxyOnline: false, acceptingRequests: false };
    assert.deepEqual(healthStatus(refused, 503), { ...refused, reason: 'refused' });
    assert.deepEqual(healthStatus(recovering, 503), unknown);
    assert.deepEqual(healthStatus(recovering, 502), unknown);
    assert.deepEqual(healthStatus(recovering, 504), { ...unknown, reason: 'timeout' });
});

test('online polls update quarantine text and color without a warning or disconnect', async t => {
    const nodes = [];
    const context = {
        mainApi: 'openai', onlineStatus: 'no_connection', eventTypes: {}, eventSource: { on() {} },
        chatCompletionSettings: { chat_completion_source: 'custom', custom_url: TARGET, custom_model: MODEL },
    };
    globalThis.window = { context, P22Guard: { coverage: 'protected' }, addEventListener() {} };
    globalThis.document = {
        hidden: false, addEventListener() {}, querySelector() { return null; }, querySelectorAll() { return []; },
        createElement() {
            const node = { style: {}, dataset: {}, setAttribute() {} };
            nodes.push(node);
            return node;
        },
    };
    globalThis.MutationObserver = class {};
    t.after(() => { delete globalThis.window; delete globalThis.document; delete globalThis.MutationObserver; });
    t.mock.method(globalThis, 'setInterval', () => {});
    let payload = online;
    t.mock.method(globalThis, 'fetch', async () => Response.json(payload));

    // Stub browser and host modules only for this import. Run the real polling and rendering code.
    const modules = new Map([
        ['/scripts/st-context.js', 'export const getContext = () => window.context'],
        ['/script.js', 'export function setOnlineStatus(s) { window.context.onlineStatus = s } export function displayOnlineStatus() {}'],
        ['./origins.js', 'export const guardOriginAllowed = true'],
        ['./settings-order.js', 'export const installSettingsOrder = () => null'],
    ]);
    const hook = registerHooks({ resolve(specifier, context, next) {
        if (modules.has(specifier)) return { url: 'data:text/javascript,' + encodeURIComponent(modules.get(specifier)), shortCircuit: true };
        return next(specifier, context);
    } });
    let statusMessage;
    try { ({ statusMessage } = await import('../health.js')); }
    finally { hook.deregister(); }

    await window.P31Health.check();
    context.onlineStatus = 'connected';
    const badge = nodes.find(node => node.id === 'p31-health');
    const warning = nodes.find(node => node.id === 'p31-health-warning');
    for (const [input, label, color, background] of [
        [recovering, '守护 18098 · Gemma4 在线（旧请求隔离中）', '#ffeab4', '#514222'],
        [online, '守护 18098 · Gemma4 在线', '#bbe8cf', '#143e32'],
    ]) {
        payload = input;
        const snapshot = await window.P31Health.check();
        assert.equal(snapshot.ready, true);
        assert.equal(snapshot.acceptingRequests, true);
        assert.equal(statusMessage(snapshot), label);
        assert.equal(badge.textContent, label + ' · 本轮已接管');
        assert.equal(badge.style.color, color);
        assert.equal(badge.style.backgroundColor, background);
        assert.equal(warning.hidden, true);
        assert.equal(context.onlineStatus, 'connected');
    }

    // A disconnected user stays disconnected, even after a healthy probe.
    context.onlineStatus = 'no_connection';
    context.extensionSettings = { connectionManager: { selectedProfile: 'first' } };
    await window.P31Health.check();
    assert.equal(context.onlineStatus, 'no_connection');
    context.onlineStatus = 'connected';
    payload = {};
    await window.P31Health.check();
    assert.equal(context.onlineStatus, 'no_connection');
    context.extensionSettings.connectionManager.selectedProfile = 'second';
    payload = online;
    await window.P31Health.check();
    assert.notEqual(context.onlineStatus, 'no_connection');

    // Leaving Guard altogether drops any pending automatic recovery.
    payload = {};
    await window.P31Health.check();
    assert.equal(context.onlineStatus, 'no_connection');
    context.mainApi = 'other';
    await window.P31Health.check();
    context.mainApi = 'openai';
    payload = online;
    await window.P31Health.check();
    assert.equal(context.onlineStatus, 'no_connection');
});
