// P3.6 B.2, one queue per ST document plus cross-page revalidation. Install before p22-guard captures baseFetch.
// No storage. Only the connection projection survives a comparison, never the settings
// payload, credentials, response or profile names. The public trace has no string IDs.
const SAVE = '/api/settings/save';
const READ = '/api/settings/get';
const NOTICE = 'b1-settings-order';
const proxy = 'http://127.0.0.1:18098/v1';

export function projection(main, o, manager) {
    if (!o || typeof o !== 'object' || typeof main !== 'string') throw Error('settings-shape');
    const profiles = manager?.profiles ?? [];
    if (!Array.isArray(profiles)) throw Error('profiles-shape');
    // ST may sort the selector by different display names or locales. Compare
    // by unique identity and retain BOTH representations of the connection.
    const list = profiles.map(p => {
        const snapshot = p['custom-connection']?.settings;
        return [p.id, p['api-url'], p.model, p.preset, snapshot?.custom_url, snapshot?.custom_model];
    });
    const ids = list.map(row => row[0]);
    const stable = ids.every(id => typeof id === 'string' && id.trim()) && new Set(ids).size === ids.length;
    if (stable) list.sort((a, b) => a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0);
    const selected = manager?.selectedProfile || null;
    const index = selected ? list.findIndex(row => row[0] === selected) : -1;
    const matches = selected ? list.filter(row => row[0] === selected) : [];
    const url = o.custom_url || '';
    let port = 0;
    try { port = Number(new URL(url).port) || 0; } catch {}
    const routed = value => {
        try { return new URL(value).origin === new URL(proxy).origin; } catch { return false; }
    };
    const guarded = main === 'openai' && o.chat_completion_source === 'custom' &&
        (routed(url) || matches.some(row => routed(row[1]) || routed(row[4])));
    const sameUrl = value => !value || String(value).replace(/\/$/, '') === String(url).replace(/\/$/, '');
    const inconsistent = guarded && !!selected && (matches.length !== 1 || matches.some(row =>
        !sameUrl(row[1]) || !sameUrl(row[4]) ||
        (!!row[2] && row[2] !== o.custom_model) || (!!row[5] && row[5] !== o.custom_model) ||
        (!!row[3] && row[3] !== o.preset_settings_openai)));
    const key = JSON.stringify([main, o.chat_completion_source, !!o.reverse_proxy, url,
        o.custom_model, o.preset_settings_openai, selected, list]);
    return { key, port, count: list.length, index, guarded, inconsistent };
}

function fromSettings(s) {
    return projection(s.main_api, s.oai_settings, s.extension_settings?.connectionManager);
}

async function submitted(input, init) {
    // Standard ST sends JSON.stringify(payload). The gzip case is opt-in upstream.
    const isRequest = typeof Request !== 'undefined' && input instanceof Request;
    const headers = new Headers(init?.headers ?? (isRequest ? input.headers : undefined));
    const encoding = headers.get('content-encoding')?.trim().toLowerCase();
    let body = init?.body;
    if (body == null && isRequest) body = input.clone().body;
    if (!encoding && typeof body === 'string') return fromSettings(JSON.parse(body));
    if (encoding && encoding !== 'gzip' && encoding !== 'identity') throw Error('encoding');
    let stream = new Response(body).body;
    if (encoding === 'gzip') stream = stream.pipeThrough(new DecompressionStream('gzip'));
    return fromSettings(await new Response(stream).json());
}

export function installSettingsOrder(getContext, { scope = window, timeoutMs = 10000, pollMs = 120 } = {}) {
    if (scope.B1Order) return scope.B1Order;
    const base = scope.fetch;
    const readLive = () => {
        const c = getContext();
        return projection(c.mainApi, c.chatCompletionSettings, c.extensionSettings?.connectionManager);
    };
    const events = [];
    let confirmed = readLive(), current = confirmed, tail = Promise.resolve();
    let seq = 0, pending = 0, comparisons = 0, matched = 0, stale = 0, conflicts = 0;
    let phase = 'idle', fault = '', snapshot, outstandingRoute = false;


    // A short origin-wide marker coordinates ordinary tabs, including insecure LAN
    // origins without Web Locks. No profile, user, setting or persistent device ID.
    const sharedKey = 'st.b2.connection-write.v1', tabKey = 'st.b2.connection-pending.v1';
    const random = globalThis.crypto.getRandomValues(new Uint32Array(4));
    const nonce = Array.from(random, n => n.toString(16).padStart(8, '0')).join('');
    let own = '', peer = false, interrupted = false, sessionMarked = false, closed = false;
    let storageOK = true, sessionOK = true, checks = 0, checking = false, epoch = 0;
    let lastCheck = 0, needCheck = true, poll, probeController, saveController;
    let page = 0;
    try {
        interrupted = scope.sessionStorage.getItem(tabKey) === '1';
        if (interrupted) scope.sessionStorage.removeItem(tabKey);
    } catch { sessionOK = false; }
    if (interrupted) fault = 'interrupted';
    function marker() {
        try { return scope.localStorage.getItem(sharedKey) || ''; }
        catch { storageOK = false; return ''; }
    }
    function otherWriter() {
        const token = marker();
        return !!token && token !== own && Number(token.split(':')[0]) > Date.now();
    }
    function claim(id) {
        if (otherWriter()) return false;
        if (!storageOK) return true; // readback-only fallback, still check before every POST
        const lease = (Date.now() + timeoutMs + 3000) + ':' + nonce + ':' + id;
        try { scope.localStorage.setItem(sharedKey, lease); }
        catch { storageOK = false; return true; }
        own = lease;
        return marker() === lease;
    }
    function owns() { return !own ? !storageOK : marker() === own && Number(own.split(':')[0]) > Date.now(); }
    function release() {
        if (own && owns()) {
            try { scope.localStorage.removeItem(sharedKey); } catch { storageOK = false; }
        }
        own = '';
    }
    function remember(on) {
        if (!sessionOK || sessionMarked === on || interrupted || closed) return;
        try {
            if (on) scope.sessionStorage.setItem(tabKey, '1');
            else scope.sessionStorage.removeItem(tabKey);
            sessionMarked = on;
        } catch { sessionOK = false; }
    }
    async function readDisk(signal) {
        const res = await base.call(scope, READ, {
            method: 'POST', credentials: 'same-origin', mode: 'same-origin',
            redirect: 'error', cache: 'no-store', signal,
            headers: getContext().getRequestHeaders(), body: '{}',
        });
        if (res.status !== 200 || res.redirected) throw Error('read-error');
        const payload = await res.json();
        if (signal.aborted || typeof payload?.settings !== 'string') throw Error('read-error');
        return fromSettings(JSON.parse(payload.settings));
    }
    function invalidateDisk() {
        epoch++;
        probeController?.abort();
        needCheck = true;
        peer = otherWriter();
        publish(peer ? 'peer-saving' : 'recheck');
    }
    // Never assign remote settings to ST. Only compare with our previously accepted
    // baseline. A later save must not overwrite an externally changed route.
    function verifyDisk() {
        if (pending || checking || fault || closed || scope.document?.hidden ||
            scope.navigator?.onLine === false) return;
        if (otherWriter()) {
            if (!peer) invalidateDisk();
            return;
        }
        const revision = epoch;
        checking = true;
        peer = false;
        publish('checking');
        const ctrl = probeController = new AbortController();
        let timer;
        const deadline = new Promise((_, reject) => {
            timer = setTimeout(() => { ctrl.abort(); reject(Error('read-timeout')); }, timeoutMs);
        });
        Promise.race([readDisk(ctrl.signal), deadline]).then(disk => {
            if (revision !== epoch || fault || closed || pending) return;
            checks++;
            if (otherWriter()) return invalidateDisk();
            if (disk.key !== confirmed.key) {
                conflicts++;
                fault = 'conflict';
                publish('external-conflict', seq, disk);
                return;
            }
            needCheck = false;
            lastCheck = Date.now();
            publish('checked', seq, disk);
        }).catch(() => {
            if (revision !== epoch || closed || fault) return;
            needCheck = true;
            lastCheck = Date.now();
            publish('check-error');
        }).finally(() => {
            clearTimeout(timer);
            probeController = undefined;
            checking = false;
            if (revision !== epoch && needCheck) verifyDisk();
        });
    }
    function revalidate() {
        if (closed || fault) return;
        invalidateDisk();
        verifyDisk();
    }

    function publish(status, id = seq, item = current) {
        const dirty = current.key !== confirmed.key;
        const state = fault || (current.inconsistent ? 'profile-conflict' : peer ? 'peer-saving' :
            pending ? phase : dirty ? 'dirty' : needCheck ? 'rechecking' : matched ? 'verified' : 'idle');
        const blocked = !!(fault || peer || needCheck || current.inconsistent || dirty || outstandingRoute);
        const inconsistent = current.inconsistent || ([8097, 18098].includes(current.port) &&
            !!(peer || fault || needCheck));
        remember(dirty || outstandingRoute);
        const row = Object.freeze({ at: Date.now(), seq: id, status, state, pending, comparisons,
            matched, stale, conflicts, count: item.count, index: item.index, port: item.port });
        events.push(row);
        if (events.length > 192) events.shift();
        const changed = !snapshot || blocked !== snapshot.blocked || state !== snapshot.state ||
            current.guarded !== snapshot.guarded || inconsistent !== snapshot.inconsistent;
        snapshot = Object.freeze({ ...row, seq, count: current.count, index: current.index,
            port: current.port, blocked, dirty, guarded: current.guarded,
            inconsistent, halted: !!fault, checks, peer, interrupted, storageOK, sessionOK });
        if (changed) scope.dispatchEvent(new Event(NOTICE));
    }
    function observe() {
        if (closed) return snapshot;
        try {
            const next = readLive();
            if (next.key !== current.key) {
                current = next;
                publish('changed');
            }
        } catch {
            if (!fault) { fault = 'invalid'; publish(fault); }
        }
        if (!fault && !closed && !pending && !checking && !scope.document?.hidden) {
            const due = Date.now() - lastCheck;
            if (peer || (needCheck && due >= 3000) || due >= 15000) verifyDisk();
        }
        return snapshot;
    }
    function halt(status, id, item) {
        if (!fault) fault = status;
        publish(status, id, item);
        throw Error('ST settings write not verified');
    }
    async function transact(input, init, id) {
        if (closed) throw Error('ST page closed');
        if (fault) return halt('blocked', id);
        const controller = saveController = new AbortController();
        const signal = controller.signal;
        const external = init?.signal ?? input?.signal;
        const stop = () => controller.abort();
        external?.addEventListener('abort', stop, { once: true });
        const timer = setTimeout(stop, timeoutMs);
        let sent = false, dropped = false;
        const aborted = new Promise((_, reject) => {
            signal.addEventListener('abort', () => reject(Error('cancelled')), { once: true });
        });
        const work = async () => {
            const expected = await submitted(input, init);
            if (signal.aborted) throw Error('cancelled');
            observe();
            if (fault) return halt('blocked', id);
            if (expected.key !== current.key) {
                stale++;
                dropped = true;
                publish('stale', id, expected);
                throw Error('ST settings superseded before dispatch');
            }
            phase = 'saving';
            outstandingRoute = expected.key !== confirmed.key;
            publish('sent', id, expected);
            const local = { mode: 'same-origin', credentials: 'same-origin',
                redirect: 'error', cache: 'no-store', signal };
            if (closed || !claim(id)) {
                conflicts++;
                return halt('conflict', id);
            }
            // Leave the B.1 X-ST-Settings-Seq marker exclusively on save + post-ACK read.
            const before = await readDisk(signal);
            if (signal.aborted || closed || fault) throw Error('cancelled');
            checks++;
            if (!owns() || before.key !== confirmed.key) {
                conflicts++;
                return halt('conflict', id, before);
            }
            current = readLive();
            if (expected.key !== current.key) {
                stale++;
                dropped = true;
                publish('stale', id, expected);
                throw Error('ST settings superseded before dispatch');
            }
            sent = true;
            const hdr = new Headers(init?.headers ?? input?.headers);
            hdr.set('X-ST-Settings-Seq',String(id));
            const response = await base.call(scope, input, { ...init, ...local, headers:hdr });
            if (signal.aborted) throw Error('cancelled');
            if (response.status === 409 || response.status === 412) {
                conflicts++;
                return halt('conflict', id);
            }
            // ST may return HTTP 200 with an error object on write failures.
            if (response.status !== 200 || response.redirected ||
                (await response.clone().json())?.result !== 'ok') return halt('bad-ack', id);
            if (signal.aborted || fault) throw Error('cancelled');
            phase = 'verifying';
            publish('ack', id, expected);
            const res = await base.call(scope, READ, { ...local, method: 'POST',
                headers: {...getContext().getRequestHeaders(),'X-ST-Settings-Seq':String(id)}, body: '{}' });
            if (signal.aborted || closed || fault) throw Error('cancelled');
            if (res.status !== 200 || res.redirected) return halt('read-error', id);
            const payload = await res.json();
            if (signal.aborted || fault) throw Error('cancelled');
            if (typeof payload?.settings !== 'string') return halt('read-error', id);
            const disk = fromSettings(JSON.parse(payload.settings));
            comparisons++;
            if (closed || !owns() || disk.key !== expected.key) {
                conflicts++;
                return halt('conflict', id, disk);
            }
            matched++;
            needCheck = false;
            peer = false;
            lastCheck = Date.now();
            confirmed = disk;
            current = readLive();
            publish(current.key === disk.key ? 'match' : 'superseded', id, disk);
            return response;
        };
        try {
            if (external?.aborted) throw Error('cancelled');
            return await Promise.race([work(), aborted]);
        } catch (err) {
            if (fault || dropped) throw err;
            // A timed-out POST may still commit. Do not dispatch queued writes behind it.
            if (!sent && (signal.aborted || external?.aborted)) {
                publish('cancelled', id);
                throw Error('ST settings write cancelled');
            }
            return halt(sent ? 'uncertain' : 'invalid', id);
        } finally {
            saveController = undefined;
            if (!sent || !fault || fault === 'conflict') release();
            clearTimeout(timer);
            external?.removeEventListener('abort', stop);
        }
    }

    function ordered(input, init) {
        const method = init?.method ?? input?.method;
        if (method?.toUpperCase() !== 'POST') return base.apply(this, arguments);
        let url;
        try { url = new URL(input?.url ?? input, scope.location.href); }
        catch { return base.apply(this, arguments); }
        if (url.origin !== scope.location.origin || url.pathname !== SAVE) return base.apply(this, arguments);
        const id = ++seq, queuedPage = page;
        epoch++;
        probeController?.abort();
        pending++;
        if (pending === 1) phase = 'queued';
        observe();
        publish('queued', id);
        const job = tail.then(async () => {
            // A refresh can leave a live storage marker until its normal expiry.
            // Do not steal it. No POST has left this page yet. Always use the
            // ordinary before-write comparison after the prior writer releases.
            if (!closed && !fault && otherWriter()) {
                invalidateDisk();
                const end = Date.now() + timeoutMs + 3500;
                while (otherWriter() && Date.now() < end && !closed && !fault && page === queuedPage) {
                    if (init?.signal?.aborted || input?.signal?.aborted) throw Error('ST settings write cancelled');
                    await new Promise(resolve => setTimeout(resolve, 90));
                }
                if (closed || page !== queuedPage) throw Error('ST page closed');
                if (otherWriter()) return halt('peer-timeout', id);
                peer = false;
            }
            if (closed || page !== queuedPage) throw Error('ST page closed');
            return transact(input, init, id);
        }).finally(() => {
            pending--;
            outstandingRoute = false;
            phase = pending ? 'queued' : 'idle';
            observe();
            publish('settled', id);
            if (!pending && needCheck) verifyDisk();
        });
        // The caller receives its own original response or failure. Never retry.
        tail = job.then(() => {}, () => {});
        return job;
    }

    const api = Object.freeze({
        get state() { return snapshot.state; },
        get pending() { return pending; },
        get blocked() { return snapshot.blocked; },
        get snapshot() { return snapshot; },
        get events() { return events.slice(); },
        observe,
        async wait(ms = 10000) {
            const end = Date.now() + Math.max(0, Math.min(60000, Number(ms) || 0));
            do {
                const state = observe();
                if (!pending && (fault || (!state.dirty && !needCheck && !peer))) return state;
                await new Promise(resolve => setTimeout(resolve, 40));
            } while (Date.now() < end);
            return observe();
        },
    });
    scope.B1Order = api;
    scope.fetch = ordered;
    peer = otherWriter();
    publish('installed');
    scope.addEventListener('storage', e => {
        if (e.key !== sharedKey && e.key !== null) return;
        if (closed || fault) return;
        if (own && !owns()) {
            conflicts++;
            fault = 'conflict';
            publish('lease-lost');
            return;
        }
        revalidate();
    });
    function stopPolling() {
        if (poll !== undefined) scope.clearInterval(poll);
        poll = undefined;
    }
    function startPolling() {
        if (pollMs && !closed && !scope.document?.hidden) poll ??= scope.setInterval(observe, pollMs);
    }
    scope.addEventListener('pagehide', () => {
        stopPolling();
        remember(outstandingRoute || current.key !== confirmed.key);
        closed = true;
        page++;
        saveController?.abort();
        invalidateDisk();
    });
    scope.addEventListener('pageshow', () => { closed = false; startPolling(); revalidate(); });
    scope.addEventListener('focus', revalidate);
    scope.addEventListener('online', revalidate);
    scope.addEventListener('offline', invalidateDisk);
    scope.document?.addEventListener('visibilitychange', () => {
        if (scope.document.hidden) { stopPolling(); invalidateDisk(); }
        else { startPolling(); revalidate(); }
    });
    verifyDisk();
    startPolling();
    return api;
}
