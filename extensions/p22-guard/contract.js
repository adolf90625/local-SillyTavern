// Only the fixed Guard route uses these wire contracts.
export const MODEL = 'rpbizkit-gemma4-v2-26b-a4b.q8_0';
export const TARGET = 'http://127.0.0.1:18098/v1';
const faults = new Set(['capacity', 'storage_unavailable', 'clock_unavailable', 'ledger_corrupt',
    'commit_indeterminate', 'initialization_failed']);

// Health and Guard error envelopes only. Never retain arbitrary server text.
export async function readSmallJson(res) {
    const buffer = new Uint8Array(8192);
    const reader = res.body.getReader();
    let size = 0;
    try {
        if (Number(res.headers.get('content-length')) > buffer.length) throw Error();
        for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            if (size + value.byteLength > buffer.length) throw Error();
            buffer.set(value, size);
            size += value.byteLength;
        }
        return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, size)));
    } catch {
        void reader.cancel().catch(() => {});
        throw Error('invalid-envelope');
    } finally {
        reader.releaseLock();
    }
}

export function healthStatus(v, status) {
    const unknown = { state: 'unconfirmed', acceptingRequests: false };
    if (status === 503 && v?.state === 'proxy-offline' && v.proxyOnline === false && v.acceptingRequests === false)
        return { state: 'proxy-offline', proxyOnline: false, acceptingRequests: false, reason: 'refused' };
    if (status === 504) return { ...unknown, reason: 'timeout' };
    if (status !== 200 || v?.proxyOnline !== true || v.ok !== v.ready ||
        ['ready', 'busy', 'proxyBusy', 'draining', 'acceptingRequests', 'storageAvailable', 'recoveryRequired']
            .some(k => typeof v[k] !== 'boolean') || (v.proxyBusy && !v.busy) ||
        !(faults.has(v.ledgerState) || ['ready', 'recovering'].includes(v.ledgerState))) return unknown;
    const details = {
        proxyOnline: true, loaded: typeof v.loaded === 'boolean' ? v.loaded : null,
        busy: v.busy, proxyBusy: v.proxyBusy, draining: v.draining,
        ledgerState: v.ledgerState, storageAvailable: v.storageAvailable,
        recoveryRequired: v.recoveryRequired, acceptingRequests: false,
        lastFailureCategory: faults.has(v.lastFailureCategory) ? v.lastFailureCategory : null,
    };
    if (v.draining) return { ...details, state: 'draining', reason: 'shutdown' };
    if (!v.storageAvailable || faults.has(v.ledgerState))
        return { ...details, state: 'ledger-unavailable', reason: v.storageAvailable ? v.ledgerState : 'storage_unavailable' };
    if (v.ledgerState === 'recovering' || v.recoveryRequired)
        return { ...details, state: 'recovering', reason: 'recovering' };
    if (v.ready && v.loaded === true && v.model === MODEL && v.reason === null &&
        v.state === (v.busy ? 'busy' : 'online') && v.acceptingRequests === !v.busy)
        return { ...details, state: v.state, acceptingRequests: v.acceptingRequests };
    if (!v.ready && !v.acceptingRequests && ['unloaded', 'engine-offline', 'model-mismatch', 'unconfirmed'].includes(v.state))
        return { ...details, state: v.state, reason: ['timeout', 'refused'].includes(v.reason) ? v.reason : null };
    return { ...details, ...unknown };
}

const record = v => v !== null && typeof v === 'object' && !Array.isArray(v);
const exactKeys = (v, keys) => record(v) && Object.keys(v).length === keys.length && keys.every(k => Object.hasOwn(v, k));
const text = v => typeof v === 'string' && v.length > 0 && v.isWellFormed();

// The proxy emits a canonical LF envelope, not the upstream token stream.
// ST's forwardFetchResponse may strip both MIME and X-Guard-Truncated.
export function validateEnvelope(wire, headers) {
    const mime = headers.get('content-type')?.split(';', 1)[0].trim().toLowerCase();
    if (mime && mime !== 'text/event-stream') throw Error('invalid-content-type');
    const lines = wire.split('\n\n', 6);
    if (lines.pop() !== '' || lines.pop() !== 'data: [DONE]' || ![2, 3].includes(lines.length)) throw Error('missing-done');
    const frames = lines.map((line, i) => {
        if (!line.startsWith('data: ') || /[\r\n]/.test(line)) throw Error('frame');
        let f;
        try { f = JSON.parse(line.slice(6)); } catch { throw Error('invalid-frame'); }
        const keys = ['id', 'object', 'created', 'model', 'choices'];
        if (i === lines.length - 1) keys.push('usage', 'truncated');
        if (!exactKeys(f, keys) || f.object !== 'chat.completion.chunk' || !Number.isSafeInteger(f.created) ||
            !text(f.id) || !f.id.startsWith('p2-') || f.model !== MODEL ||
            !Array.isArray(f.choices) || f.choices.length !== 1 ||
            !exactKeys(f.choices[0], ['index', 'delta', 'finish_reason']) || f.choices[0].index !== 0)
            throw Error('invalid-frame');
        return f;
    });
    const end = frames.pop(), body = frames.at(-1).choices[0].delta, final = end.choices[0];
    if (frames.some(f => f.id !== end.id || f.created !== end.created || f.choices[0].finish_reason !== null) ||
        !exactKeys(final.delta, []) || !['stop', 'length'].includes(final.finish_reason) ||
        (end.usage !== null && !record(end.usage)) || end.truncated !== (final.finish_reason === 'length'))
        throw Error('invalid-finish');
    const header = headers.get('x-guard-truncated');
    if (header !== null && header !== String(end.truncated)) throw Error('invalid-truncation');
    const first = frames[0].choices[0].delta;
    if (first?.role !== 'assistant' || !text(body?.content) || !body.content.trim() ||
        !exactKeys(body, first === body ? ['role', 'content'] : ['content']) ||
        (first !== body && (!exactKeys(first, ['role', 'reasoning_content']) || !text(first.reasoning_content))))
        throw Error('invalid-content');
    return end.truncated;
}
