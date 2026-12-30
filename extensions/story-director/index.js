import { syncMesToSwipe } from '../../../../script.js';
import { IMAGE_OVERSWIPE, SCROLL_BEHAVIOR } from '../../../constants.js';
import { api, ApiError, chinese } from './api.js';
import {
    attachmentState, attachResult, branchRecord, comicRequest, createBinding, defaults, locate, sameTarget, syncDeletedMedia,
} from './binding.js';
import { createProgress, decorate, mountControls, openStudio, showIssue } from './ui.js';
import { fallbackCapabilities, mediaInlined, reconcile, turnOffInlining, validCapabilities } from './config.js';

const context = () => SillyTavern.getContext();
const { eventSource, eventTypes, extensionSettings } = context();
const saved = extensionSettings.storyDirector ?? {};
const settings = extensionSettings.storyDirector = { ...defaults };
for (const key of [...Object.keys(defaults), 'previousOverswipe', 'resumeOnEnable']) {
    if (Object.hasOwn(saved, key)) settings[key] = saved[key];
}
const tasks = new Map();
const reported = new Map();
let config = fallbackCapabilities;
reconcile(settings, config);
let session = new AbortController();
let studio;
let opening = false;
let submitting = false;
let releasing = false;
let recoveryTimer;
let healthSequence = 0;

function restoreGallery() {
    const { powerUserSettings, saveSettingsDebounced } = context();
    if (!settings.previousOverswipe) return;
    if (powerUserSettings.image_overswipe === IMAGE_OVERSWIPE.ROLLOVER) {
        powerUserSettings.image_overswipe = settings.previousOverswipe;
        const select = document.getElementById('image_overswipe');
        if (select) select.value = powerUserSettings.image_overswipe;
    }
    delete settings.previousOverswipe;
    saveSettingsDebounced();
}

// The ST extension manager saves settings before reloading the page.
// Restore its gallery preference even if the in-chat switch was left on.
export function onDisable() {
    if (settings.enabled) {
        settings.resumeOnEnable = true;
        change('enabled', false);
    }
}

export function onEnable() {
    if (settings.resumeOnEnable) {
        delete settings.resumeOnEnable;
        change('enabled', true);
    }
}

function change(key, value) {
    settings[key] = value;
    if (key === 'enabled') {
        if (!value) {
            restoreGallery();
            session.abort();
            clearTimeout(recoveryTimer);
            for (const task of tasks.values()) clearTask(task);
            document.querySelectorAll('dialog.sdr-dialog').forEach(d => d.close());
            controls.setHealth(undefined);
        }
        session = new AbortController();
        refreshChat();
    }
    controls.refresh();
    context().saveSettingsDebounced();
}

async function checkHealth(signal = session.signal, kind) {
    const serial = kind ? null : ++healthSequence;
    try {
        const health = await api.health(signal, kind);
        if (!kind && serial === healthSequence) controls.setHealth(health);
        return health;
    } catch (error) {
        if (!kind && !signal.aborted && serial === healthSequence) controls.setHealth(null);
        throw error;
    }
}

function refreshHealth() {
    checkHealth().catch(() => { /* The lamp shows the connection failure. */ });
}

async function release() {
    if (releasing) return;
    const { signal } = session;
    releasing = true;
    controls.refresh();
    try {
        await api.release(signal);
        toastr.success('已释放显存');
        refreshHealth();
    } catch (error) {
        if (!signal.aborted) showIssue(error, release);
    } finally {
        releasing = false;
        controls.refresh();
    }
}

function disableInlining() {
    if (turnOffInlining(context(), document.getElementById('openai_media_inlining'))) {
        toastr.success('已关闭图片内联，聊天中的作品仍会保留。');
    }
    controls.refresh();
}

const controls = mountControls(settings, {
    change, health: refreshHealth, release, releasing: () => releasing,
    inlining: () => mediaInlined(context()), disableInlining,
});

async function syncCapabilities() {
    let next;
    try { next = await api.capabilities(); }
    catch { return; } // Offline: leave both existing controls and user selections intact.
    if (!validCapabilities(next)) return;
    config = next;
    reconcile(settings, config);
    controls.setCapabilities(config);
    if (studio?.dialog.open) studio.setCapabilities(config);
}
syncCapabilities();
context().renderExtensionTemplateAsync('third-party/story-director', 'settings')
    .then(html => controls.settingsPanel(html))
    .catch(() => toastr.warning('工坊设置页加载失败，仍可使用聊天顶部的控制条。'));

function rowFor(index) {
    return document.querySelector(`#chat .mes[mesid="${index}"]`);
}

function renderRows() {
    const ctx = context();
    const active = new Map();
    for (const task of tasks.values()) {
        const target = locate(ctx, task.job.binding);
        const row = target && rowFor(target.index);
        if (!row) {
            task.inline.node.remove();
            continue;
        }
        active.set(row, task);
        if (task.inline.node.parentNode !== row.querySelector('.mes_media_wrapper')?.parentNode) {
            row.querySelector('.mes_media_wrapper')?.after(task.inline.node);
        }
    }
    for (const row of document.querySelectorAll('#chat .mes[mesid]')) {
        const message = ctx.chat[Number(row.getAttribute('mesid'))];
        const record = branchRecord(message);
        const show = settings.enabled && Boolean(record?.comicId);
        decorate(row, show, active.has(row), () => choosePanel(row), panel => paint(row, panel), record?.layout);
    }
    if (studio?.dialog.open && !locate(ctx, studio.binding)) studio.dialog.close();
}

function bindRow(row) {
    if (!settings.enabled || !row.isConnected) return null;
    try {
        const binding = createBinding(context(), Number(row.getAttribute('mesid')));
        if (Array.from(tasks.values()).some(task => sameTarget(binding, task.job.binding) ||
            locate(context(), task.job.binding)?.index === binding.messageIndex)) {
            toastr.info('这一楼正在生成，请稍候或点取消。');
            return null;
        }
        return binding;
    } catch (error) {
        toastr.warning(chinese(error.message, '暂时无法选择这一楼。'));
        return null;
    }
}

function paint(row, panel = null) {
    const binding = bindRow(row);
    if (binding) submit(binding, { panel });
}

document.addEventListener('click', event => {
    if (!settings.enabled) return;
    const brush = event.target.closest?.('#chat .mes .sd_message_gen');
    if (!brush) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    paint(brush.closest('.mes'));
}, true);

async function choosePanel(row) {
    if (opening || studio?.dialog.open) return;
    const binding = bindRow(row);
    if (!binding) return;
    const { signal } = session;
    const comicId = locate(context(), binding)?.message.extra.storyDirector.comicId;
    if (!comicId) return;
    opening = true;
    try {
        const comic = await api.comic(comicId, signal);
        if (signal.aborted || studio?.dialog.open ||
            locate(context(), binding)?.message.extra.storyDirector.comicId !== comicId) return;
        studio = openStudio(binding, comic, {
            reroll: (view, panel) => submit(binding, { panel, view }),
            video: (view, video) => submit(binding, { video, view }),
        }, config);
        studio.dialog.addEventListener('close', () => {
            if (!studio?.dialog.open) studio = undefined;
        }, { once: true });
    } catch (error) {
        if (!signal.aborted) showIssue(error, () => choosePanel(row));
    } finally {
        opening = false;
    }
}

// ST can resolve a skipped or failed save without a result or a success event.
// Verify the original chat on disk, including the attachment on recovery retries.
async function saveVerified(ctx, binding, message, signal, job, expected = 'attached') {
    let timer;
    try {
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), 60000); });
        if (await Promise.race([ctx.saveChat(), timeout]) === false) return false;
        if (signal.aborted || locate(context(), binding)?.message !== message) return false;
        const chat = await api.savedChat(ctx, binding, signal);
        if (!Array.isArray(chat) || signal.aborted || locate(context(), binding)?.message !== message) return false;
        const saved = locate({ ...ctx, chat }, binding)?.message;
        if (!saved) return false;
        const matches = extra => {
            const info = extra?.storyDirector;
            if (info?.messageUid !== binding.messageUid) return false;
            return !job || attachmentState(extra, job) === expected;
        };
        const swipe = saved.swipe_info?.[saved.swipe_id ?? 0];
        return matches(message.extra) && matches(saved.extra) && (!swipe || matches(swipe.extra));
    } catch (error) {
        if (!signal.aborted) console.warn('[story-director] Chat save verification failed', error?.name);
        return false;
    } finally {
        clearTimeout(timer);
    }
}

async function submit(binding, options) {
    const { view, video, panel } = options;
    const { signal } = session;
    if (!settings.enabled || (view && !view.dialog.open)) return;
    if (submitting) return toastr.info('正在提交上一项任务，请稍候。');
    const retry = () => submit(binding, options);
    const kind = video ? 'video' : 'comic';
    let posting = false;
    submitting = true;
    view?.lock(true);
    try {
        const health = await checkHealth(signal, kind);
        if (signal.aborted || (view && !view.dialog.open)) return;
        if (!health.readyForArt) {
            showIssue(health, retry);
            return;
        }
        const target = locate(context(), binding);
        if (!target) return toastr.warning('楼层或分支已改变，请回到原楼层重试。');
        const comicId = target.message.extra.storyDirector.comicId;
        if (view && view.comicId !== comicId) return toastr.warning('作品已经更新，请重新打开。');
        if (!panel && !video && !target.message.mes?.trim()) return toastr.warning('这一楼还没有可画的文字。');
        // Persist the UID before posting: a reload during generation must be recoverable.
        syncMesToSwipe(target.index);
        if (!await saveVerified(context(), binding, target.message, signal)) {
            if (!signal.aborted) {
                toastr.warning(context().t`Chat could not be saved`);
                scheduleRecovery();
            }
            return;
        }
        let style = settings;
        if (panel) {
            const original = view?.settings ?? await api.comic(comicId, signal);
            style = { ...settings, layout: original.layout ?? '3panel', style: original.style };
        }
        const ctx = context();
        const current = locate(ctx, binding);
        if (signal.aborted || (view && !view.dialog.open)) return;
        if (!current || current.message !== target.message || current.message.extra.storyDirector.comicId !== comicId) {
            return toastr.warning('楼层或作品已改变，请重新选择。');
        }
        binding = { ...binding, messageIndex: current.index };
        const body = video ? { binding, ...video } : comicRequest(ctx, binding, style, panel, config);
        posting = true;
        const accepted = await (video ? api.submitVideo(body, signal) : api.submitComic(body, signal));
        if (!signal.aborted) track({ ...accepted, kind, binding, layout: body.options?.layout, startedAt: Date.now() }, view, panel);
    } catch (error) {
        if (signal.aborted) return;
        if (posting && error instanceof ApiError && (!error.status || (error.status >= 200 && error.status < 300))) {
            // A dropped POST response may still mean the job was accepted. Never repost blindly.
            toastr.warning('连接中断，正在查找已提交的任务。');
            scheduleRecovery();
        } else {
            showIssue(error, retry);
        }
    } finally {
        submitting = false;
        if (view?.dialog.open && !Array.from(tasks.values()).some(t => t.view === view)) {
            view.lock(false);
            if (video) view.preflight();
        }
    }
}

function update(task) {
    const state = task.cancelling ? { ...task.job, state: 'cancelling' }
        : task.disconnected ? { ...task.job, progress: null, stageLabel: '连接中断，正在重连…' } : task.job;
    task.inline.update(state);
    task.modal?.update(state);
}

function clearTask(task) {
    clearTimeout(task.timer);
    task.inline.node.remove();
    if (task.view?.dialog.open) task.view.reset();
    tasks.delete(task.job.jobId);
}

async function cancel(task) {
    if (task.cancelling || task.job.state === 'completed') return;
    task.cancelling = true;
    update(task);
    try {
        const reply = await api.cancel(task.job.jobId, task.signal);
        if (task.job.state !== 'completed') task.job.state = reply.state;
        update(task);
    } catch (error) {
        task.cancelling = false;
        update(task);
        if (!task.signal.aborted && tasks.has(task.job.jobId)) showIssue(error);
    }
}

function track(job, view, panel) {
    if (!job.jobId || tasks.has(job.jobId) || job.acked) return;
    const task = { job, signal: session.signal, view, panel };
    const stop = () => cancel(task);
    task.inline = createProgress(stop);
    if (view?.dialog.open) task.modal = view.run(job, stop);
    tasks.set(job.jobId, task);
    update(task);
    renderRows();
    poll(task);
}

async function finish(task) {
    const { job, signal, view, panel } = task;
    const ctx = context();
    const attached = attachResult(ctx, job);
    if (!attached) {
        toastr.info('作品已完成，回到原聊天和原分支后会自动挂载。');
        return;
    }
    const { index, message, added, deleted } = attached;
    if (deleted) syncDeletedMedia(message);
    else syncMesToSwipe(index);
    const row = rowFor(index);
    if (row && added) ctx.appendMediaToMessage(message, jQuery(row), SCROLL_BEHAVIOR.KEEP);
    if (!await saveVerified(ctx, job.binding, message, signal, job, deleted ? 'deleted' : 'attached')) {
        if (!signal.aborted) scheduleRecovery();
        return;
    }

    if (added) {
        const cache = job.result.cache;
        const hits = cache?.panels?.filter(p => p.hit).length;
        const suffix = hits === undefined ? '' : ' · 缓存命中 ' + hits + '/2 格' +
            (Number.isFinite(cache.executionMs) ? ' · 渲染 ' + (cache.executionMs / 1000).toFixed(2) + ' 秒' : '');
        const single = job.result.comic?.layout === 'single';
        toastr.success(job.kind === 'video' ? '视频已生成' : single ? '单图已生成' : '条漫已生成' + suffix);
    }
    api.ack(job.jobId, signal).catch(() => {
        if (!signal.aborted) scheduleRecovery();
    });
    if (deleted) return;
    if (view?.dialog.open) {
        if (job.kind === 'video') view.dialog.close();
        else {
            view.reset(job.result.comic, panel);
            task.view = undefined;
        }
    }
}

// Both polling and load/chat-change recovery may observe the same failure.
// Keep only a job ID across reloads while its acknowledgement is outstanding.
async function reportFailure(job, signal) {
    const { jobId, error } = job;
    if (signal.aborted || job.acked || !jobId || !locate(context(), job.binding)) return;
    const state = reported.get(jobId);
    if (state === 'sending' || state === 'acked') return;
    const key = 'storyDirector.failure.' + jobId;
    let shown = state === 'retry';
    try { shown ||= sessionStorage.getItem(key) === '1'; } catch { /* Private browsing. */ }
    if (!shown) {
        const reason = chinese(error?.message ?? error, '请检查 MOSS 队列和可用显存后重试。');
        showIssue({ failed: true, code: job.errorCode ?? error?.code ?? 'generation_failed',
            message: (job.kind === 'video' ? '视频' : '图片') + '生成失败。' + reason });
        try { sessionStorage.setItem(key, '1'); } catch { /* Deduplicate in memory. */ }
    }
    reported.set(jobId, 'sending');
    try {
        await api.ack(jobId, signal);
        reported.set(jobId, 'acked');
        try { sessionStorage.removeItem(key); } catch { /* Storage unavailable. */ }
        if (reported.size > 200) reported.delete(reported.keys().next().value);
    } catch {
        reported.set(jobId, 'retry');
        if (!signal.aborted) scheduleRecovery();
    }
}

async function poll(task) {
    const { signal } = task;
    const { jobId, binding, kind } = task.job;
    try {
        if (task.job.state !== 'completed') {
            const latest = await api.job(jobId, signal);
            if (signal.aborted) return;
            if (latest.jobId !== jobId || kind !== latest.kind || !sameTarget(binding, latest.binding)) {
                throw new ApiError('任务与原楼层不匹配，已停止挂载。', null, 400);
            }
            task.job = latest;
        }
        task.disconnected = false;
        update(task);
        const { state } = task.job;
        if (state === 'completed') {
            await finish(task);
        } else if (state === 'cancelled' || state === 'canceled') {
            toastr.info('已取消生成');
        } else if (state === 'failed' || state === 'error') {
            reportFailure(task.job, signal);
        } else {
            const fastReroll = task.panel && Date.now() - task.job.startedAt < 5000;
            task.timer = setTimeout(() => poll(task), fastReroll ? 250 : 1000);
            return;
        }
    } catch (error) {
        if (signal.aborted) return;
        if (error instanceof ApiError && (!error.status || error.status >= 500)) {
            task.disconnected = true;
            update(task);
            task.timer = setTimeout(() => poll(task), 3500);
            return;
        }
        showIssue(error);
    }
    if (!signal.aborted) {
        clearTask(task);
        renderRows();
        refreshHealth();
    }
}

function scheduleRecovery() {
    clearTimeout(recoveryTimer);
    recoveryTimer = setTimeout(recover, 5000);
}

async function recover() {
    const chatId = context().chatId;
    if (!settings.enabled || !chatId) return;
    const { signal } = session;
    try {
        const { jobs } = await api.pending(chatId, signal);
        if (signal.aborted || context().chatId !== chatId) return;
        for (const job of jobs) {
            if (job.acked || !locate(context(), job.binding)) continue;
            if (job.state === 'failed' || job.state === 'error') {
                reportFailure(job, signal);
                continue;
            }
            if (['cancelled', 'canceled'].includes(job.state)) continue;
            track(job);
        }
    } catch (error) {
        if (!signal.aborted && (!error.status || error.status >= 500)) scheduleRecovery();
    }
}

function refreshChat() {
    renderRows();
    if (!settings.enabled) return;
    // Older saves can still have a stale swipe even if the server has no pending jobs.
    for (const message of context().chat) syncDeletedMedia(message);
    refreshHealth();
    recover();
}

document.getElementById('image_overswipe')?.addEventListener('input', () => { delete settings.previousOverswipe; });
document.getElementById('openai_media_inlining')?.addEventListener('input', () => queueMicrotask(controls.refresh));
eventSource.on(eventTypes.SETTINGS_UPDATED, controls.refresh);
eventSource.on(eventTypes.APP_READY, refreshChat);
eventSource.on(eventTypes.CHAT_CHANGED, refreshChat);
// ST emits the URL after removing media from the message and before saving the chat.
eventSource.on(eventTypes.MEDIA_ATTACHMENT_DELETED, url => {
    if (!settings.enabled || !url) return;
    for (const message of context().chat) syncDeletedMedia(message, url);
});
eventSource.on(eventTypes.MESSAGE_RECEIVED, (index, type) => {
    if (!settings.enabled || type !== 'swipe') return;
    const message = context().chat[index];
    if (message?.extra?.storyDirector && !branchRecord(message)) {
        delete message.extra.storyDirector;
        syncMesToSwipe(index);
    }
});
eventSource.on(eventTypes.MESSAGE_SWIPED, refreshChat);
eventSource.on(eventTypes.MESSAGE_SWIPE_DELETED, ({ messageId } = {}) => {
    // ST splices the arrays before replacing a deleted visible swipe.
    const message = context().chat[messageId];
    const active = message?.swipe_id;
    if (message && (message.swipes?.[active] !== message.mes ||
        message.swipe_info?.[active]?.extra?.storyDirector?.messageUid !== message.extra?.storyDirector?.messageUid)) {
        scheduleRecovery();
    } else refreshChat();
});
for (const type of [eventTypes.MORE_MESSAGES_LOADED, eventTypes.CHARACTER_MESSAGE_RENDERED,
    eventTypes.USER_MESSAGE_RENDERED, eventTypes.MESSAGE_UPDATED, eventTypes.MESSAGE_DELETED]) {
    eventSource.on(type, renderRows);
}
window.addEventListener('online', () => { syncCapabilities(); refreshChat(); });
// ST can insert a copied message without emitting a render event. Ignore streaming text changes.
const chatElement = document.getElementById('chat');
new MutationObserver(records => {
    if (!settings.enabled) return;
    let changed = false;
    let inserted = false;
    for (const { target, addedNodes, removedNodes } of records) {
        if (target === chatElement) {
            inserted ||= Array.from(addedNodes).some(node => node.matches?.('.mes'));
            continue;
        }
        // Keeping the server file skips MEDIA_ATTACHMENT_DELETED. ST redraws
        // the gallery after its save, so persist a corrected snapshot once.
        if (!removedNodes.length || !target.matches?.('.mes_media_wrapper')) continue;
        const row = target.closest('.mes[mesid]');
        if (row?.isConnected && syncDeletedMedia(context().chat[Number(row.getAttribute('mesid'))])) changed = true;
    }
    if (changed) context().saveChat().catch(() => toastr.warning(context().t`Chat could not be saved`));
    if (inserted) renderRows();
}).observe(chatElement, { childList: true, subtree: true });
setInterval(() => {
    for (const task of tasks.values()) update(task);
}, 1000);
setInterval(() => {
    if (settings.enabled && !document.hidden && document.querySelector('.sdr-quick[open], #story-director-settings .inline-drawer-content')?.getClientRects().length) {
        refreshHealth();
    }
}, 15000);
