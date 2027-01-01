import './table-b2.js';
import { yaml } from '/lib.js';
import { createMarkRequest } from './mark-b2.js';
import { renderCurrentCoverage, statusMessage } from './health.js';
import { MODEL, TARGET, validateEnvelope, readSmallJson } from './contract.js';
import { guardOriginAllowed } from './origins.js';
import { getContext } from '/scripts/st-context.js';
import { power_user } from '/scripts/power-user.js';
import { redisplayChat } from '/script.js';
import { isRegenerateCommand, blockRegeneration, isGuardRoute } from './regenerate.js';
const generatePath = '/api/backends/chat-completions/generate';
const submitted = new WeakSet();
const types = new Set(['normal', 'swipe', 'continue']);
const storageKey = 'p22-local-enabled';
const baseFetch = window.fetch;
const eventLog = [];
let active, pending, serial = 0, epoch = 0, progress = 0;
let enabled = true, persistent = true;
if (guardOriginAllowed) {
    try { enabled = localStorage.getItem(storageKey) !== 'off'; }
    catch { persistent = false; }
}
const { eventSource: bus, eventTypes: E } = getContext();
const note = (kind, t, details = {}) => {
    eventLog.push({kind, at:Date.now(), token:t?.token, type:t?.type, ...details});
    if (eventLog.length > 256) eventLog.splice(0,64);
};
const key = c => JSON.stringify([c.characterId, c.characters[c.characterId]?.avatar, c.chatId]);
const eligible = c => !c.groupId && c.chatId && c.mainApi === 'openai' &&
    c.chatCompletionSettings?.chat_completion_source === 'custom' && !c.chatCompletionSettings.reverse_proxy &&
    c.chatCompletionSettings?.custom_url === TARGET && c.chatCompletionSettings.custom_model === MODEL;

// Both solo and group regeneration delete replies before the fetch guard can reject them.
// Hosts that expose the pre-delete event can also guard programmatic retries.
bus.on('before_regenerate', request => {
    const c = getContext();
    if (!request || !isGuardRoute(c)) return;
    request.cancel = true;
    window.toastr?.warning(c.t`18098 守护模式下请右滑生成新候选，保留原回复。`);
});
function guardRegenerate(event, c = getContext()) {
    if (!blockRegeneration(event, c)) return;
    window.toastr?.warning(c.t`18098 守护模式不支持“重新生成”（会先删旧回复再被拦截），请直接点击回复右侧箭头右滑（Swipe）生成新候选。`);
}

document.addEventListener('click', event => {
    const button = event.target.closest?.('#option_regenerate, .mes_regenerate, #mes_regenerate, #send_but');
    if (!button || (button.id === 'send_but' && !isRegenerateCommand(document.getElementById('send_textarea')?.value))) return;
    guardRegenerate(event);
}, true);

// Ctrl+Enter uses jQuery.trigger('click'), which skips native click capture.
document.addEventListener('keydown', event => {
    if (event.key !== 'Enter' || event.altKey || event.target.closest?.('dialog')) return;
    const input = document.getElementById('send_textarea');
    if (!input || (!event.ctrlKey && (event.target !== input || event.shiftKey || event.isComposing))) return;
    const shortcut = event.ctrlKey && input.value === '';
    if (!shortcut && !isRegenerateCommand(input.value)) return;
    const c = getContext();
    if (c.Popup.util.isPopupOpen() || (!shortcut && !c.shouldSendOnEnter())) return;
    if (event.ctrlKey && $('.mes_edit_done:visible, .mes_reasoning_edit_done:visible').length) return;
    guardRegenerate(event, c);
}, true);

// A fetch wrapper may delegate to us or bypass us. Remember only a witnessed
// handoff for this page/route. Never retain a request, response or message.
const recentMs = 60000;
let attached = false, proof;
function profile(c) { return c.extensionSettings?.connectionManager?.selectedProfile; }
function validProof(c) {
    return proof && proof.epoch === epoch && proof.owner === key(c) &&
        proof.profile === profile(c) && proof.preset === c.chatCompletionSettings.preset_settings_openai &&
        proof.outer === window.fetch && enabled && eligible(c) && c.chatCompletionSettings.stream_openai;
}
function coverage() {
    const c = getContext();
    if (window.B1Order?.blocked) return 'unverified';
    if (proof && (!validProof(c) || (proof.until && Date.now() >= proof.until))) proof = null;
    if (!enabled || !eligible(c) || !c.chatCompletionSettings.stream_openai) return 'proxy-only';
    if (!attached) return 'unattached';
    if (active) return proof?.token === active.token && !active.cancelled && same(active) ? 'protected' : 'unverified';
    if (c.streamingProcessor) return 'proxy-only';
    if (proof?.until) return 'recent';
    return window.fetch === protectedFetch ? 'available' : 'unverified';
}
function forgetProof() {
    proof = null;
    renderCurrentCoverage();
}
function beginProof(t, c) {
    proof = { token:t.token, epoch, owner:t.owner, profile:profile(c), outer:window.fetch,
        preset:c.chatCompletionSettings.preset_settings_openai };
    renderCurrentCoverage();
}
function finishProof(t) {
    if (proof?.token === t.token && validProof(getContext()) && !t.cancelled) {
        proof.until = Date.now() + recentMs;
    }
}

// MESSAGE_SWIPED precedes GENERATION_STARTED. The template listener can
// already allocate a candidate's MVU/EJS slots while preparing the prompt.
const scoped = ['variables', 'variables_initialized', 'is_ejs_processed'];
const clean = new WeakMap();
let earlySwipe;
function slot(m, k, n) {
    const a = m[k];
    if (!Array.isArray(a)) return {had:Object.hasOwn(m,k), value:structuredClone(a)};
    const own = Object.hasOwn(a,n);
    return {len:a.length, own, value:own ? structuredClone(a[n]) : undefined};
}
function remember() {
    const c = getContext(), m = c.chat.at(-1);
    if (!enabled || !eligible(c) || !m || m.is_user || earlySwipe || pending?.type==='swipe') return;
    const n = m.swipes?.length || 1;
    if ((m.swipe_id ?? 0) !== n-1 || (active?.type==='swipe' && !active.done)) return;
    clean.set(m,{owner:key(c),epoch,n,index:c.chat.length-1,mes:m.mes,slots:scoped.map(k=>slot(m,k,n))});
}
function captureSwipe(id) {
    if (!enabled || active) return;
    const c = getContext(), index = c.chat.length-1, m = c.chat[index];
    if (!eligible(c) || !m || m.is_user || Number(id)!==index) return;
    const n = m.swipes?.length;
    if (!n || m.swipe_id!==n) { remember(); return; }
    const info = m.swipe_info?.[n-1];
    if (!info || earlySwipe || pending?.type==='swipe') return;
    // Core has synced swipe_info and cleared live metadata. Keep the rendered
    // message itself, never the possibly unexpanded source in swipes[n-1].
    const t = {token:++serial,type:'swipe',owner:key(c),epoch,anchor:m,index,initial:index+1,n,
        mes:m.mes,info:structuredClone(info),slots:scoped.map(k=>slot(m,k,n))};
    const before = clean.get(m);
    if (before && before.owner===t.owner && before.epoch===epoch && before.index===index &&
        before.n===n && before.mes===m.mes) {
        // Another makeFirst handler may have run ahead of us. Only borrow
        // the trusted shape of a newly materialized provisional slot.
        t.slots = t.slots.map((s,i)=>s.own && !before.slots[i].own ? before.slots[i] : s);
    }
    earlySwipe = t;
    note('swipe-baseline',t,{index,n});
}
function ownsSwipe(t) {
    const c = getContext();
    return t.epoch===epoch && t.owner===key(c) && c.chat.length===t.initial &&
        c.chat[t.index]===t.anchor && [t.n,t.n-1].includes(t.anchor.swipe_id);
}
function undoSlot(m,k,n,s) {
    const a = m[k];
    if (s.len===undefined && s.had) {
        // A legacy single object can be promoted to an array by the template.
        if (Array.isArray(a)) m[k]=structuredClone(s.value);
        return;
    }
    if (!Array.isArray(a)) return;
    if (s.own) a[n]=structuredClone(s.value);
    else delete a[n];
    // Preserve holes, prior lengths, unrelated entries and array identity.
    const len = s.len ?? 0;
    while (a.length>len && !Object.hasOwn(a,a.length-1)) a.pop();
    if (s.len===undefined && !Object.keys(a).length) delete m[k];
}
function restoreSwipe(t) {
    if (!ownsSwipe(t)) return false;
    const {anchor:m,n,info} = t;
    if (!Array.isArray(m.swipes) || !Array.isArray(m.swipe_info) ||
        m.swipes.length<n || m.swipes.length>n+Number(!!t.entered) ||
        m.swipe_info.length<n || m.swipe_info.length>n+Number(!!t.entered)) return false;
    if (m.swipes.length>n) m.swipes.pop();
    if (m.swipe_info.length>n) m.swipe_info.pop();
    scoped.forEach((k,i)=>undoSlot(m,k,n,t.slots[i]));
    m.swipe_id=n-1;
    m.mes=t.mes;
    for (const k of ['extra','send_date','gen_started','gen_finished']) {
        if (Object.hasOwn(info,k)) m[k]=structuredClone(info[k]);
        else delete m[k];
    }
    return true;
}
async function beforeRequestEnded() {
    const t = earlySwipe || (pending?.type==='swipe' ? pending : null);
    if (!t || active) return;
    if (earlySwipe===t) earlySwipe=null;
    if (pending===t) pending=null;
    const ok = restoreSwipe(t);
    note(ok ? 'rollback-before-request' : 'discard-foreign',t);
    if (ok) await redisplayChat({startIndex:t.index,fade:false});
}

function prepare(type, options, dryRun) {
    if (!dryRun) forgetProof();
    if (!enabled || dryRun || active) return;
    pending = null;
    if (!types.has(type)) return;
    const c = getContext();
    if (!eligible(c)) return;
    const anchor = c.chat.at(-1);
    let t;
    if (type==='swipe') {
        t=earlySwipe;
        earlySwipe=null;
        if (!t || !ownsSwipe(t) || t.n!==anchor.swipe_id || t.n!==anchor.swipes?.length) {
            pending=null;
            note('swipe-unbound',t);
            return;
        }
    } else {
        t={token:++serial,type,owner:key(c),epoch,anchor,initial:c.chat.length};
        if (type==='continue') t.base=structuredClone(anchor);
    }
    pending = t;
    note('snapshot',t,{initial:t.initial});
}
function same(t) {
    const c = getContext();
    return t.epoch === epoch && t.owner === key(c) && t.anchor === c.chat[t.index] &&
        c.streamingProcessor === t.sp && active === t;
}
function interrupt(t, reason) {
    if (!t || t.cancelled || t.done) return;
    t.cancelled = reason;
    if (proof?.token === t.token) forgetProof();
    note('cancel',t,{reason});
    t.ac.abort();
    t.reader?.cancel().catch(()=>{});
    t.sp.abortController.abort();
    // The caller can abort between receiving the envelope and invoking generate().
    if (t.hook && !t.playing) void discard(t, reason).catch(() => note('rollback-error', t));
}
function check(t) {
    if (!same(t)) interrupt(t,'owner-changed');
    if (t.cancelled || t.ac.signal.aborted || t.sp.abortController.signal.aborted)
        throw new DOMException('P2.2 cancelled', 'AbortError');
}
function release(t) {
    clearInterval(t.watch);
    clearTimeout(t.deadline);
    t.sp.abortController.signal.removeEventListener('abort', t.onAbort);
    if (t.hook && t.sp.generate === t.hook) {
        if (t.originalGenerate) t.sp.generate = t.originalGenerate;
        else delete t.sp.generate;
    }
    t.preview?.remove();
    if (active === t) { active = null; progress = 0; }
    if (proof?.token === t.token && !proof.until) proof = null;
    renderCurrentCoverage();
}
function discard(t, reason) {
    if (t.done || t.released) return;
    clearTimeout(t.deadline);
    clearInterval(t.watch);
    return t.discard ??= Promise.resolve().then(() => rollback(t, reason)).finally(() => {
        t.released = true;
        release(t);
    });
}
async function rollback(t, reason) {
    if (t.done) return;
    let local = same(t);
    // For an HTTP rejection ST still needs the sanitized error notification.
    if (reason === 'rejected') note('rejected',t);
    else interrupt(t,reason);
    if (local) {
        const c = getContext();
        // The outgoing user message belongs to the source and must survive.
        if (t.type === 'normal') {
            if (t.entered && c.chat.length === t.length+1 && !c.chat.at(-1).is_user) c.chat.pop();
        } else if (t.type==='swipe') {
            local=restoreSwipe(t);
        } else {
            c.chat[t.index] = structuredClone(t.base);
        }
        if (local && (t.type === 'swipe' || t.entered)) {
            await redisplayChat({startIndex: t.type === 'normal' ? t.length : t.index, fade:false});
        }
    }
    if (local && reason === 'rejected' && t.guardRejected) finishProof(t);
    note(local ? 'rollback' : 'discard-foreign',t);
}
async function readEnvelope(res,t) {
    // The A proxy produces one LF-delimited body record and a finish record,
    // optionally preceded by one reasoning record. No general SSE rewrites.
    // Start only after headers. A stalled response and a slow but progressing
    // response have different deadlines. Neither [DONE] nor a timer commits data.
    const idleMs = 6000, totalMs = 20000, limit = 4194304;
    const reader = t.reader = res.body.getReader();
    const decoder = new TextDecoder('utf-8',{fatal:true,ignoreBOM:true});
    const started = performance.now(), hardEnd = started + totalMs;
    const doneMarker = '\n\ndata: [DONE]\n\n';
    let tail = '', lastProgress = started, wire = '', size = 0, sawDone = false;
    function remaining() {
        return Math.min(lastProgress + idleMs, hardEnd) - performance.now();
    }
    function expire() {
        // Check again on read resolution. A background tab can defer timers.
        if (remaining() > 0) return false;
        interrupt(t, performance.now() >= hardEnd ? 'response-timeout' :
            sawDone ? 'missing-eof' : 'missing-tail');
        return true;
    }
    function arm() {
        clearTimeout(t.deadline);
        const ms = remaining();
        t.deadline = setTimeout(() => {
            if (!expire() && !t.cancelled && t.reader === reader) arm();
        }, Math.max(1, Math.ceil(ms)));
    }
    try {
        if (res.status !== 200 || Number(res.headers.get('content-length')) > limit) throw Error('invalid-response');
        arm();
        for (;;) {
            const {value,done} = await reader.read();
            check(t);
            if (expire()) { check(t); throw Error('expired'); }
            if (done) break;
            if (!value.byteLength) continue;
            if (sawDone) throw Error('data-after-done');
            if (!size) note('first',t);
            size += value.byteLength;
            if (size > limit) throw Error('oversize');
            // Match across byte boundaries. Escaped JSON newlines cannot end a frame.
            const fragment = decoder.decode(value,{stream:true});
            const boundary = tail + fragment;
            const pos = boundary.indexOf(doneMarker);
            if (pos >= 0 && pos + doneMarker.length !== boundary.length) throw Error('data-after-done');
            sawDone = pos >= 0;
            tail = boundary.slice(1 - doneMarker.length);
            wire += fragment;
            lastProgress = performance.now();
            arm();
        }
        wire += decoder.decode();
    } finally {
        clearTimeout(t.deadline);
        reader.releaseLock();
        t.reader = null;
    }
    t.truncated = validateEnvelope(wire, res.headers);
    note('validated',t,{bytes:size, truncated:t.truncated});
    return new Response(wire, { status: 200, headers: {
        'Content-Type': 'text/event-stream; charset=utf-8', 'X-Guard-Truncated': String(t.truncated),
    } });
}
function show(t,text) {
    if (!text) return;
    if (!t.preview) {
        const el = t.preview = document.createElement('div');
        el.id='p22-preview'; el.setAttribute('aria-label','待确认的回复');
        el.style.cssText='white-space:pre-wrap;overflow:auto;max-height:36vh;padding:12px;border-left:3px solid var(--SmartThemeQuoteColor);overflow-wrap:anywhere';
        document.querySelector('#chat').append(el);
        note('preview',t);
    }
    progress = text.length;
    t.preview.textContent = text;
    t.preview.scrollTop=t.preview.scrollHeight;
}
// Stage the real OpenAI generator (including the built-in smooth player).
// The standard processor sees only a completed result, never a display prefix.
function stage(t) {
    const sp=t.sp, native=sp.generate;
    if (Object.hasOwn(sp, 'generate')) t.originalGenerate = native;
    t.deadline = setTimeout(() => interrupt(t, 'playback-timeout'), 20000);
    sp.generate=t.hook=async function() {
        if (t.playing || t.released || t.cancelled) throw Error('守护已结束本轮请求');
        t.playing = true;
        clearTimeout(t.deadline);
        const original=sp.generator;
        try {
            let final;
            for await (const packet of original.call(sp)) {
                check(t);
                final=packet;
                if (power_user.smooth_streaming) show(t,packet.text);
            }
            check(t);
            if (!final?.text?.trim()) throw Error('empty');
            t.preview?.remove();
            // Only the new candidate starts with fresh per-message extra.
            // Never clear chat metadata, global variables or existing swipe_info.
            if (t.type==='swipe') t.anchor.extra={};
            t.entered=true;
            sp.generator=async function*(){check(t);yield final;};
            const result=await native.call(sp);
            check(t);
            if (!sp.isFinished || sp.isStopped || result!==final.text) throw Error('unfinished');
            t.done=true;
            finishProof(t);
            note('admitted',t);
            release(t);
            if (t.truncated) window.toastr?.warning('本轮回复已达到长度上限，内容被截断。请先核对末条消息。');
            return result;
        } catch (err) {
            await discard(t,'playback');
            throw err;
        } finally {sp.generator=original;}
    };
}
// Per action, never persisted to settings. Android Chrome on HTTP has getRandomValues but not randomUUID.
const markRequest = createMarkRequest(yaml);
const instructions='18098 仅支持已启用回复保护的单人流式对话。请启用保护并刷新，或在连接菜单手动选择 8097 直连。';
function stopHere(message) {
    window.toastr?.warning(message);
    throw Error(message);
}
const rejectionMessages = Object.freeze({
    duplicate_id: '本轮操作已登记，未再次提交。请核对末条消息。',
    draining: '守护正在安全关闭，已停止接收新请求。',
    storage_unavailable: '守护账本存储不可用，已暂停发送。请检查存储状态。',
    model_mismatch: '上游响应型号不符，本轮已中断。请核对模型设置。',
    unsupported_finish: '上游回复的结束原因不受支持，本轮已中断。请核对末条消息。',
    data_after_done: '上游在结束标记后仍发送数据，本轮已中断。',
});
async function rejectedResponse(res, t) {
    // ST may display error.message as HTML. Only pass local, fixed messages.
    t.deadline = setTimeout(() => interrupt(t, 'error-timeout'), 6000);
    let code;
    try {
        const payload = await readSmallJson(res);
        if (payload?.error?.type === 'p2_guard') code = payload.error.code;
    } catch { /* An unknown failure cannot release the operation ID. */ }
    clearTimeout(t.deadline);
    check(t);
    const retryable = (res.status === 429 && ['busy', 'upstream_busy'].includes(code)) ||
        (res.status === 400 && code === 'invalid_request');
    t.guardRejected = res.status === 422 && typeof code === 'string' && code.startsWith('guard_');
    const known = typeof code === 'string' && Object.hasOwn(rejectionMessages, code);
    const message = retryable ? (res.status === 429 ? '模型正忙，本轮尚未提交。请稍后再试。' :
        '请求参数无效，本轮尚未提交。请核对参数。') :
        known ? rejectionMessages[code] :
        res.status === 428 ? instructions :
        t.guardRejected ? '回复未通过守护校验，本轮已中断。请核对末条消息。' :
        '请求被拒绝或结果未确认。请先核对末条消息，勿连续重发。';
    await discard(t, 'rejected');
    // No automatic retry. Only an specific retry within this same processor
    // may reuse a conclusively unclaimed ID. A swipe needs a fresh baseline.
    const c = getContext();
    if (retryable && !t.cancelled && !pending && t.type !== 'swipe' && c.streamingProcessor === t.sp &&
        epoch === t.epoch && key(c) === t.owner && c.chat.length === t.length) {
        submitted.delete(t.sp);
        pending = { token:t.token, type:t.type, owner:t.owner, epoch, initial:t.initial,
            anchor:c.chat[t.index], base:t.base, op:t.op, retryFor:t.sp };
    }
    return Response.json({ error: { message, type: 'p2_guard', code: retryable || known ? code : 'guard_rejected' } },
        { status: res.status });
}
async function protectedFetch(input, init) {
    if (!active && proof && typeof input === 'string' && input.endsWith('/chat-completions/generate')) forgetProof();
    if (typeof input!=='string' || !input.endsWith('/chat-completions/generate') ||
        typeof init?.body!=='string') return baseFetch.apply(this,arguments);
    const c=getContext(), sp=c.streamingProcessor;
    let req;
    try { req = JSON.parse(init.body); }
    catch { throw Error('生成请求格式无效，本轮未发送。'); }
    if (req.chat_completion_source!=='custom') return baseFetch.apply(this,arguments);
    const target=req.custom_url?.replace(/\/$/,'');
    const direct=target==='http://127.0.0.1:8097/v1';
    if (!direct && target !== TARGET) return baseFetch.apply(this,arguments);
    if (window.B1Order?.observe()?.blocked) return stopHere('连接设置尚未核实，请核对其他页面的更改，确认后刷新。');
    if (direct) return baseFetch.apply(this,arguments);
    if (!enabled || !eligible(c) || !types.has(sp?.type) || init.signal!==sp.abortController.signal ||
        req.stream !== true || req.reverse_proxy || req.custom_url !== TARGET || req.model !== MODEL ||
        input !== generatePath || init.method?.toUpperCase() !== 'POST') return stopHere(instructions);
    const t=pending;
    if (active || submitted.has(sp) || !t || (t.retryFor && t.retryFor !== sp) ||
        t.type!==sp.type || key(c)!==t.owner || epoch!==t.epoch ||
        (t.type==='swipe' && (!ownsSwipe(t) || t.anchor.swipe_id!==t.n || t.anchor.swipes?.length!==t.n))) {
        if (!active && t?.type==='swipe') await beforeRequestEnded();
        throw Error('守护未能确认本轮所属会话');
    }
    pending=null;
    const index=c.chat.length-1;
    if (t.type!=='normal' && (c.chat[index]!==t.anchor || index!==t.initial-1)) throw Error('守护检测到会话已改变');
    Object.assign(t,{sp, index, length:c.chat.length, anchor:c.chat[index], ac:new AbortController()});
    active=t;
    t.onAbort=()=>interrupt(t,'stopped');
    sp.abortController.signal.addEventListener('abort',t.onAbort,{once:true});
    t.watch=setInterval(()=>{if (!same(t)) interrupt(t,'owner-changed');},20);
    try {
        check(t);
        const selected = profile(c), preset = c.chatCompletionSettings.preset_settings_openai;
        const health = await window.P31Health.check();
        check(t);
        const current = getContext();
        if (window.B1Order?.observe()?.blocked || !eligible(current) || selected !== profile(current) ||
            preset !== current.chatCompletionSettings.preset_settings_openai ||
            health !== window.P31Health.snapshot || !health.acceptingRequests) {
            t.blocked = true;
            return stopHere(health.acceptingRequests ? '连接配置已变化，请重新核对。' :
                statusMessage(health) || '当前守护连接未核实，本轮未发送。');
        }
        let marked;
        try {marked=markRequest(t,req,init);}
        catch {t.headerFailure=true;throw Error('请求头无法安全合并');}
        submitted.add(sp);
        note('request',t,{index});
        t.deadline = setTimeout(() => interrupt(t, 'headers-timeout'), 250000);
        const response = baseFetch.call(this, input, { ...marked, mode: 'same-origin', redirect: 'error' });
        beginProof(t,c);
        const res = await response;
        clearTimeout(t.deadline);
        check(t);
        if (!res.ok) return await rejectedResponse(res, t);
        const validated=await readEnvelope(res,t);
        check(t);
        stage(t);
        return validated;
    } catch(err) {
        const userCancel=t.cancelled==='stopped' || t.cancelled==='owner-changed';
        await discard(t,'incomplete');
        if (t.headerFailure) window.toastr?.warning('请求未提交。请检查自定义请求头的格式及 X-ST-Guard-Op 冲突。');
        else if (!userCancel && !t.blocked) window.toastr?.warning('回复未完整送达。请先重新打开当前聊天，核对末条消息，勿连续重发。');
        throw err;
    }
}
function setEnabled(value) {
    if (active || earlySwipe || pending?.type==='swipe') {window.toastr?.warning('请在本次生成结束后切换保护。');return false;}
    enabled=!!value; pending=null;
    try { localStorage.setItem(storageKey, enabled?'on':'off'); }
    catch { persistent = false; }
    // Disabled means no reply intervention or marking. Retain a route warning before a rejected request.
    if (window.fetch===baseFetch) { window.fetch=protectedFetch; attached=true; }
    forgetProof();
    button.textContent=enabled?'18098 回复保护已启用 · 点击禁用':'18098 回复保护已禁用 · 点击启用';
    if (!persistent) button.textContent+='（仅本页）';
    button.setAttribute('aria-pressed',String(enabled));
    return true;
}
const button=document.createElement('button');
button.type='button';button.className='menu_button';button.id='p22-toggle';
button.addEventListener('click',()=>setEnabled(!enabled));
if (guardOriginAllowed) {
    for (const event of [E.CHAT_CHANGED,E.CONNECTION_PROFILE_LOADED,E.MAIN_API_CHANGED,
        E.CHATCOMPLETION_SOURCE_CHANGED,E.CHATCOMPLETION_MODEL_CHANGED,E.OAI_PRESET_CHANGED_AFTER]) {
        if (event) bus.on(event,forgetProof);
    }
    window.addEventListener('b1-settings-order',()=>{if(window.B1Order?.blocked)forgetProof()});
    window.addEventListener('pagehide', () => {
        forgetProof();
        interrupt(active, 'stopped');
    });
    window.addEventListener('offline',forgetProof);
    document.addEventListener('visibilitychange',()=>{ if (document.hidden) forgetProof(); });
    bus.makeFirst(E.MESSAGE_SWIPED,captureSwipe);
    bus.on(E.GENERATION_STARTED, prepare);
    async function onEnd() {
        if (pending?.type !== 'swipe') pending = null;
        try {
            await beforeRequestEnded();
            remember();
            renderCurrentCoverage();
        }
        catch { note('rollback-error'); }
    }
    bus.on(E.GENERATION_STOPPED,onEnd);
    bus.on(E.GENERATION_ENDED,onEnd);
    bus.on(E.CHARACTER_MESSAGE_RENDERED,remember);
    bus.on(E.CHAT_CHANGED,()=>{epoch++;pending=null;earlySwipe=null;interrupt(active,'owner-changed');remember();});
    window.P22Guard={
        get enabled(){return enabled;}, get events(){return eventLog;},
        get progress(){return progress;}, get busy(){return !!active;},
        get persistent(){return persistent;},
        get coverage(){return coverage();},
    };
    (document.querySelector('#extensions_settings') || document.querySelector('#extensions_settings2')).prepend(button);
    setEnabled(enabled);
    remember();
}
