// Local connection monitor. Loaded for its side effects by p22-guard/index.js.
// API: window.P31Health.state, .snapshot, .events, await .check().
// #p31-health next to the native indicator; #p31-health-warning above the composer.
// Neither health nor the trace ever contains prompts, secrets or profile names.
import { getContext } from '/scripts/st-context.js';
import { setOnlineStatus, displayOnlineStatus } from '/script.js';
import { guardOriginAllowed } from './origins.js';
import { TARGET, MODEL, healthStatus, readSmallJson } from './contract.js';

import { installSettingsOrder } from './settings-order.js';
const order = guardOriginAllowed ? installSettingsOrder(getContext) : null;
const HEALTH = '/api/plugins/gemma-guard/health';
const POLL_MS = 3000, TIMEOUT_MS = 3500;
const coverageLabels = Object.freeze({
    'proxy-only': '请先启用回复保护并进入单人流式对话，或手动选 8097 直连',
    'available': '本页回滚待本轮请求验证',
    'protected': '本轮已接管',
    'recent': '最近一次请求已验证接管，下一轮重新核验',
    'unverified': '本页回滚待实际请求验证',
    'unattached': '本页未接入回滚，请保持启用并刷新',
});
const labels = Object.freeze({
    inactive: '',
    checking: '守护 18098 · 正在核验 Gemma4 连接…',
    online: '守护 18098 · Gemma4 在线',
    busy: '守护 18098 · 正在处理请求，请等待本轮结束。',
    recovering: '守护 18098 · 去重账本正在恢复，等待确认连接状态。',
    'ledger-unavailable': '守护 18098 · 去重账本不可用，已暂停发送。请检查账本状态，勿重复提交。',
    draining: '守护 18098 · 正在安全关闭，等待当前回复完成，已暂停新请求。',
    'proxy-offline': '无法连接本地守护 18098，请检查守护服务。',
    'engine-offline': '守护 18098 在线，Gemma4 推理服务离线，请检查模型服务。',
    unloaded: '守护 18098 在线，Gemma4 尚未加载。',
    'model-mismatch': '守护 18098 在线，已加载的模型与 Gemma4 配置不符。',
    unconfirmed: '暂时无法确认 18098 守护状态，请稍后再试。',
});
const ledgerLabels = Object.freeze({
    storage_unavailable: '守护 18098 · 账本存储不可用，已暂停发送。请检查磁盘空间和写入权限。',
    capacity: '守护 18098 · 去重账本已满，已暂停发送。请等待旧记录到期。',
    clock_unavailable: '守护 18098 · 无法核实系统时钟，已暂停发送。',
    ledger_corrupt: '守护 18098 · 账本校验失败，已暂停发送。请保留账本并检查故障。',
    commit_indeterminate: '守护 18098 · 账本提交结果未确认，已暂停发送。请核对末条消息，勿重发。',
    initialization_failed: '守护 18098 · 账本初始化失败，已暂停发送。请检查存储状态。',
});

export function statusMessage(snapshot) {
    if (snapshot.state === 'online' && snapshot.ledgerState === 'recovering')
        return labels.online + '（旧请求隔离中）';
    if (snapshot.state === 'ledger-unavailable' && Object.hasOwn(ledgerLabels, snapshot.reason))
        return ledgerLabels[snapshot.reason];
    return Object.hasOwn(labels, snapshot.state) ? labels[snapshot.state] : labels.unconfirmed;
}

// Module-only notification for requests shorter than the periodic UI check.
export let renderCurrentCoverage = () => {};
function install() {
    const { eventSource: bus, eventTypes: E } = getContext();
    const log = [];
    let key = null, seq = 0, pending, next = 0, suspended = false, adjusting = false;
    let paused = document.hidden;
    let snapshot = Object.freeze({ state: 'inactive', ready: false, busy: false, acceptingRequests: false, at: Date.now() });

    function route() {
        if (!guardOriginAllowed) return null;
        const c = getContext(), o = c.chatCompletionSettings;
        // Preserve the mismatch warning for a Guard profile pointing elsewhere.
        // Keep a real Guard route's identity stable during settings revalidation.
        if (o?.custom_url !== TARGET && order?.snapshot.inconsistent &&
            c.mainApi === 'openai' && o?.chat_completion_source === 'custom') return 'settings-conflict';
        if (c.mainApi !== 'openai' || o?.chat_completion_source !== 'custom' ||
            o.custom_url !== TARGET || o.custom_model !== MODEL || o.reverse_proxy) return null;
        return String(c.extensionSettings?.connectionManager?.selectedProfile ?? '');
    }

    function directSelected() {
        const c=getContext(),o=c.chatCompletionSettings;
        return c.mainApi==='openai' && o?.chat_completion_source==='custom' && !o.reverse_proxy &&
            o.custom_url==='http://127.0.0.1:8097/v1' && o.custom_model===MODEL;
    }
    let neutral=false;
    function directLabel(){
        if (!directSelected()) {
            if (neutral) { neutral=false;displayOnlineStatus(); }
            return;
        }
        neutral=true;
        const label=order?.blocked?'8097 直连 · 连接设置待核对':'8097 直连 · 不经守护 · 在线状态未核验';
        for (const node of document.querySelectorAll('.online_status_indicator.success'))node.classList.remove('success');
        for (const node of document.querySelectorAll('.online_status_text'))if(node.textContent!==label)node.textContent=label;
    }

    function makeBadge(id, parent, before) {
        const node = document.createElement('div');
        node.id = id;
        node.setAttribute('role', 'status');
        node.setAttribute('aria-live', 'polite');
        node.style.cssText = 'font-size:.92em;padding:.28em .56em;border-radius:.38em;line-height:1.4;overflow-wrap:anywhere;flex-shrink:0;';
        node.hidden = true;
        if (parent) parent.insertBefore(node, before);
        return node;
    }
    const panel = document.querySelector('#api_button_openai')?.parentElement?.parentElement;
    const form = document.querySelector('#send_form');
    const badge = makeBadge('p31-health', panel || document.querySelector('#extensions_settings'), null);
    const warning = makeBadge('p31-health-warning', form?.parentElement, form);
    function coverage() {
        return window.P22Guard?.coverage ?? 'unverified';
    }
    function renderCoverage() {
        if (!snapshot.ready) return;
        const status = coverage();
        if (status !== snapshot.coverage) snapshot = Object.freeze({ ...snapshot, coverage: status });
        const text = statusMessage(snapshot) + ' · ' + coverageLabels[status];
        if (badge.textContent !== text) badge.textContent = text;
        badge.dataset.coverage = status;
        const limited = snapshot.ledgerState === 'recovering' || !snapshot.acceptingRequests ||
            (status !== 'protected' && status !== 'recent');
        const unavailable = status==='unattached' || (status==='proxy-only' &&
            (!window.P22Guard?.enabled || getContext().groupId || !getContext().chatCompletionSettings?.stream_openai));
        warning.hidden = !unavailable && !snapshot.busy;
        if (!warning.hidden) warning.textContent = snapshot.busy ? labels.busy : coverageLabels[status];
        badge.style.color = limited ? '#ffeab4' : '#bbe8cf';
        badge.style.backgroundColor = limited ? '#514222' : '#143e32';
    }
    renderCurrentCoverage = () => {
        if (snapshot.ready && key !== null && key === route() && snapshot.coverage !== coverage()) renderCoverage();
    };
    function show(state, details = {}) {
        const at = Date.now(), ready = state === 'online' || state === 'busy';
        snapshot = Object.freeze({ state, at, ready, busy: details.busy === true,
            loaded: details.loaded ?? null, proxyBusy: details.proxyBusy === true, draining: details.draining === true,
            ledgerState: details.ledgerState ?? null, acceptingRequests: state === 'online' && details.acceptingRequests === true,
            storageAvailable: details.storageAvailable ?? null, recoveryRequired: details.recoveryRequired ?? null,
            lastFailureCategory: details.lastFailureCategory ?? null,
            coverage: ready ? coverage() : 'inactive',
            proxyOnline: details.proxyOnline === true, reason: details.reason ?? null });
        log.push(snapshot);
        if (log.length > 96) log.shift();
        const problem = !ready && state !== 'inactive' && state !== 'checking';
        const text = state==='unconfirmed' && order?.snapshot.halted ?
            '连接设置可能已在另一页面变更，或上次保存中断。请先核对已保存配置，保留未保存内容后刷新。' :
            state === 'unconfirmed' && order?.blocked ? '连接配置尚未核对。请等待保存完成，若持续提示请检查所选配置和地址。' :
            state === 'unconfirmed' && snapshot.busy
            ? '18098 守护正在处理请求，模型状态暂未核实。' : statusMessage(snapshot);
        for (const node of [badge, warning]) {
            node.dataset.state = state;
            node.hidden = node === warning ? !problem : state === 'inactive';
            if (node.textContent !== text) node.textContent = text;
            node.style.color = snapshot.acceptingRequests ? '#bbe8cf' : problem ? '#ffe0d6' : '#ffeab4';
            node.style.backgroundColor = snapshot.acceptingRequests ? '#143e32' : problem ? '#67291f' : '#514222';
        }
        if (ready) renderCoverage();
        else delete badge.dataset.coverage;
        alignNative();
    }

    // ST Custom marks even a failed /models lookup as "status check bypassed".
    // Use ST's own setter only within the exact guarded route. Never connect a
    // previously disconnected user. Restore only an online state we suspended.
    function alignNative() {
        if (directSelected()) {directLabel();return;}
        if (adjusting || key === null || key === 'settings-conflict' || key !== route()) return;
        const connected = getContext().onlineStatus !== 'no_connection';
        adjusting = true;
        try {
            if (!snapshot.ready && connected) {
                setOnlineStatus('no_connection');
                // The host can ignore status setters during a profile transition.
                suspended = getContext().onlineStatus === 'no_connection';
            } else if (snapshot.ready && suspended && !order?.blocked) {
                if (!connected) setOnlineStatus('Gemma4 连接已核验');
                suspended = getContext().onlineStatus === 'no_connection';
            }
        } finally { adjusting = false; }
    }

    async function probe(id, owner, signal) {
        let data = { state: 'unconfirmed' };
        try {
            const res = await fetch(HEALTH, { method: 'GET', mode: 'same-origin', credentials: 'same-origin',
                cache: 'no-store', referrerPolicy: 'no-referrer', redirect: 'error', signal });
            if (res.headers.get('content-type')?.split(';')[0].trim().toLowerCase() === 'application/json')
                data = healthStatus(await readSmallJson(res), res.status);
            else await res.body?.cancel();
        } catch { /* An incomplete probe is never usable. */ }
        // Re-read ST on settlement: an asynchronous switch may precede its event.
        if (id !== seq || owner !== route() || paused || document.hidden) return snapshot;
        if (order?.blocked || navigator.onLine === false) { show('unconfirmed'); return snapshot; }
        if (signal.aborted) data = { state: 'unconfirmed', reason:'timeout' };
        show(data.state, data);
        return snapshot;
    }

    function invalidate() {
        seq++;
        clearTimeout(pending?.timer);
        pending?.controller.abort();
        pending = null;
        next = 0;
    }
    function sync(force = false) {
        directLabel();
        const current = route();
        const currentCoverage = coverage();
        if (current !== key) {
            invalidate();
            // Preserve an owned suspension across Guard profiles. An unrelated
            // provider must never inherit the right to restore this status.
            key = current;
            if (key === null) suspended = false;
            show(key === null ? 'inactive' : 'checking');
        }
        if (key === null) return Promise.resolve(snapshot);
        if (order?.blocked || paused || document.hidden || navigator.onLine === false) {
            if (pending) invalidate();
            if (snapshot.state !== 'unconfirmed') show('unconfirmed');
            return Promise.resolve(snapshot);
        }
        if (snapshot.ready && snapshot.coverage !== currentCoverage) renderCoverage();
        if (pending) return pending.task;
        if (!force && Date.now() < next) return Promise.resolve(snapshot);
        const controller = new AbortController(), id = ++seq;
        const timer = setTimeout(() => controller.abort(), TIMEOUT_MS);
        const task = probe(id, key, controller.signal).finally(() => {
            clearTimeout(timer);
            if (id === seq) { pending = null; next = Date.now() + POLL_MS; }
        });
        pending = { controller, task, timer };
        return task;
    }
    function update(force) {
        try { return sync(force).catch(failed); }
        catch { return Promise.resolve(failed()); }
    }
    function failed() {
        invalidate();
        try { show('unconfirmed'); }
        catch {
            // ST may already have torn down its context and native indicator.
            snapshot = Object.freeze({ state: 'unconfirmed', at: Date.now(), ready: false, acceptingRequests: false });
        }
        return snapshot;
    }
    const refresh = () => { void update(true); };
    window.addEventListener('b1-settings-order',()=>{if(order?.blocked || snapshot.state==='unconfirmed')reset();});
    const watch = () => { void update(false); };
    // Profiles use jQuery trigger('input') before CONNECTION_PROFILE_LOADED.
    // Check the resolved configuration, not the pending dropdown selection.
    window.jQuery?.(document).on('input.p36Direct change.p36Direct',
        '#custom_api_url_text, #custom_model_id', () => {
            if (directSelected()) watch();
        });
    // setOnlineStatus redraws even when ONLINE_STATUS_CHANGED is not emitted.
    // Repair only the displayed direct label. Do not change ST's connectivity,
    // contact the model, or monitor the chat DOM. Writes are difference-only.
    const directStatusObserver = new MutationObserver(() => {
        if (directSelected()) directLabel();
    });
    for (const node of document.querySelectorAll('.online_status_indicator')) {
        directStatusObserver.observe(node, { attributes: true, attributeFilter: ['class'] });
    }
    for (const node of document.querySelectorAll('.online_status_text')) {
        directStatusObserver.observe(node, { childList: true, characterData: true, subtree: true });
    }
    function reset() {
        invalidate();
        if (key !== null && key === route()) show(paused || navigator.onLine === false ? 'unconfirmed' : 'checking');
        refresh();
    }
    let poll;
    function pause() {
        paused = true;
        clearInterval(poll);
        poll = undefined;
        invalidate();
        if (key !== null) show('unconfirmed');
    }
    function resume() {
        if (document.hidden) return pause();
        paused = false;
        poll ??= setInterval(watch, 350);
        reset();
    }
    window.P31Health = Object.freeze({
        get state() { return snapshot.state; },
        get snapshot() { return snapshot; },
        get events() { return log.slice(); },
        check: () => update(true),
    });
    bus.on(E.APP_READY, refresh);
    bus.on(E.CONNECTION_PROFILE_LOADED, reset);
    bus.on(E.MAIN_API_CHANGED, watch);
    bus.on(E.CHATCOMPLETION_SOURCE_CHANGED, watch);
    bus.on(E.CHATCOMPLETION_MODEL_CHANGED, watch);
    bus.on(E.ONLINE_STATUS_CHANGED, () => { if (!adjusting) { watch(); alignNative(); } });
    document.addEventListener('visibilitychange', () => { if (document.hidden) pause(); else resume(); });
    document.addEventListener('freeze', pause);
    document.addEventListener('resume', resume);
    window.addEventListener('pagehide', pause);
    window.addEventListener('pageshow', resume);
    window.addEventListener('offline', reset);
    window.addEventListener('online', reset);
    navigator.connection?.addEventListener?.('change', reset);
    window.addEventListener('focus', refresh);
    document.addEventListener('click', e => { if (e.target?.id === 'p22-toggle') watch(); });
    // The local check catches manual URL edits, even those without a profile event.
    // Network probes run only for TARGET. One outstanding GET at a time.
    if (!paused) poll = setInterval(watch, 350);
    queueMicrotask(watch);
}
if (guardOriginAllowed && !window.P31Health) install();

// A shared server profile can be visible on a phone. Do not contact its loopback.
// No automatic fallback. Keep other connections and their UI unchanged.
if (!guardOriginAllowed) {
    const warning=document.createElement('div');
    warning.id='p35-origin-warning';warning.setAttribute('role','alert');
    warning.style.cssText='color:#ffeab4;background:#472d16;padding:.5em;';
    warning.textContent='此入口不支持 18098 本页回复保护。请先选择 8097 直连，再发送消息。';
    const refresh=()=>{
        const c=getContext(),o=c.chatCompletionSettings;
        const show=c.mainApi==='openai' && o?.chat_completion_source==='custom' && o.custom_url===TARGET;
        if (!show) { if (warning.isConnected) warning.remove(); return; }
        if (!warning.isConnected) document.querySelector('#send_form')?.before(warning);
    };
    let poll;
    const pause = () => { clearInterval(poll); poll = undefined; };
    const resume = () => {
        if (document.hidden) return pause();
        poll ??= setInterval(refresh, 1000);
        refresh();
    };
    window.addEventListener('pagehide', pause);
    window.addEventListener('pageshow', resume);
    document.addEventListener('visibilitychange', resume);
    resume();
}
