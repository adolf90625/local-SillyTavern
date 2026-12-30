import http from 'node:http';

export const info = Object.freeze({
    id: 'gemma-guard',
    name: 'Gemma Guard Health',
    description: 'Reports the local Gemma guard status without accepting a target URL.',
});

const model = 'rpbizkit-gemma4-v2-26b-a4b.q8_0';
const limit = 8192;
const probeAgent = new http.Agent({ keepAlive: false });
const faults = new Set(['capacity', 'storage_unavailable', 'clock_unavailable', 'ledger_corrupt',
    'commit_indeterminate', 'initialization_failed']);
const flags = ['ok', 'ready', 'busy', 'proxyBusy', 'draining', 'acceptingRequests', 'storageAvailable', 'recoveryRequired'];

function unavailable(status, reason = null) {
    const offline = reason === 'refused';
    return { status, body: {
        state: offline ? 'proxy-offline' : 'unconfirmed', reason, proxyOnline: offline ? false : null,
        ok: false, ready: false, loaded: null, model: null, busy: false, proxyBusy: false, draining: false,
        ledgerState: null, acceptingRequests: false, storageAvailable: null, recoveryRequired: null, lastFailureCategory: null,
    } };
}

function project(v) {
    if (v?.stage !== 'P3.5' || v.full !== true || v.proxyOnline !== true ||
        flags.some(k => typeof v[k] !== 'boolean') || ![null, true, false].includes(v.loaded) ||
        (v.proxyBusy && !v.busy) || v.ok !== v.ready ||
        (!faults.has(v.ledgerState) && !['ready', 'recovering'].includes(v.ledgerState))) return unavailable(502);

    // The proxy quarantines old IDs but can still advertise online for fresh IDs.
    // The Tavern route waits out the entire recovery window, even with an idle model.
    let state = v.state, reason = null;
    if (v.draining) {
        state = 'draining';
        reason = 'shutdown';
    } else if (faults.has(v.ledgerState) || !v.storageAvailable) {
        state = 'ledger-unavailable';
        reason = v.storageAvailable ? v.ledgerState : 'storage_unavailable';
    } else if (v.recoveryRequired || v.ledgerState === 'recovering') {
        state = 'recovering';
        reason = 'recovering';
    } else if (v.ready) {
        if (v.loaded !== true || v.model !== model || state !== (v.busy ? 'busy' : 'online') ||
            v.reason !== null || v.acceptingRequests === v.busy) return unavailable(502);
    } else {
        if (v.model !== null || v.acceptingRequests) return unavailable(502);
        if (state === 'engine-offline' && v.loaded === null && v.reason === 'refused') reason = 'refused';
        else if (state === 'unconfirmed') reason = v.reason === 'timeout' ? 'timeout' : null;
        else if (!(state === 'unloaded' && v.loaded === false || state === 'model-mismatch' && v.loaded === true))
            return unavailable(502);
    }
    const ready = state === 'online' || state === 'busy';
    return { status: 200, body: {
        state, reason, proxyOnline: true, ok: ready, ready, loaded: v.loaded, model: ready ? model : null,
        busy: v.busy, proxyBusy: v.proxyBusy, draining: v.draining, ledgerState: v.ledgerState,
        acceptingRequests: ready && v.acceptingRequests, storageAvailable: v.storageAvailable,
        recoveryRequired: v.recoveryRequired, lastFailureCategory: faults.has(v.lastFailureCategory) ? v.lastFailureCategory : null,
    } };
}

async function probe(port, timeoutMs, shutdown) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    const signal = AbortSignal.any([deadline.signal, shutdown]);
    let response;
    try {
        response = await new Promise((resolve, reject) => {
            const call = http.get({
                host: '127.0.0.1', port, path: '/health', agent: probeAgent, signal,
                headers: { Accept: 'application/json' },
            }, resolve);
            call.once('error', reject);
        });
        if (response.statusCode !== 200 || !/^application\/json(?:\s*;|$)/i.test(response.headers['content-type'] ?? '') ||
            Number(response.headers['content-length']) > limit) return unavailable(502);
        const buffer = Buffer.allocUnsafe(limit);
        let bytes = 0;
        for await (const chunk of response) {
            if (bytes + chunk.length > limit) return unavailable(502);
            bytes += chunk.copy(buffer, bytes);
        }
        signal.throwIfAborted();
        if (!response.complete) return unavailable(502);
        return project(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, bytes))));
    } catch (err) {
        if (shutdown.aborted) return unavailable(503);
        if (deadline.signal.aborted) return unavailable(504, 'timeout');
        if (!response && err?.code === 'ECONNREFUSED') return unavailable(503, 'refused');
        return unavailable(502);
    } finally {
        clearTimeout(timer);
        response?.destroy();
    }
}

let dispose;
export async function exit() {
    const close = dispose;
    dispose = undefined;
    await close?.();
}

// Only the in-process host can supply an isolated port. No URL or incoming
// headers are forwarded. A browser disconnect cannot cancel a shared probe.
export async function init(router, { port = 18098, timeoutMs = 2200 } = {}) {
    await exit();
    const shutdown = new AbortController();
    let pending;
    dispose = () => { shutdown.abort(); return pending; };
    router.all('/health', async (req, res) => {
        res.set('Cache-Control', 'no-store');
        if (req.method !== 'GET') return res.set('Allow', 'GET').status(405).end();
        if (req.url !== '/health' || req.headers['transfer-encoding'] !== undefined ||
            Number(req.headers['content-length'] ?? 0) !== 0) return res.status(400).end();
        try {
            if (!shutdown.signal.aborted) {
                pending ??= probe(port, timeoutMs, shutdown.signal).finally(() => { pending = undefined; });
            }
            const { status, body } = shutdown.signal.aborted ? unavailable(503) : await pending;
            if (!res.destroyed && !res.writableEnded) res.status(status).json(body);
        } catch {
            if (!res.headersSent && !res.destroyed) res.status(500).end();
            else res.destroy();
        }
    });
}
