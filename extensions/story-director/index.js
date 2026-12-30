import { syncMesToSwipe } from '../../../../script.js';
import { IMAGE_OVERSWIPE, SCROLL_BEHAVIOR } from '../../../constants.js';
import { api, ApiError, chinese } from './api.js';
import {
    attachmentState, attachResult, branchRecord, comicRequest, createBinding, defaults,
    isGeneratedUrl, locate, mediaBinding, sameTarget, syncDeletedMedia,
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
            renderRows();
        }
        session = new AbortController();
        if (value) syncCapabilities();
        refreshChat();
    }
    controls.refresh();
    context().saveSettingsDebounced();
}

async function checkHealth(signal = session.signal, kind) {
    const serial = kind ? null : ++healthSequence;
    try {
        const health = await api.health(signal, kind);
        if (!kind && !signal.aborted && serial === healthSequence) controls.setHealth(health);
        return health;
    } catch (error) {
        if (!kind && !signal.aborted && serial === healthSequence) controls.setHealth(null);
        throw error;
    }
}

function refreshHealth() {
    if (!settings.enabled) return;
    checkHealth().catch(() => { /* The lamp shows the connection failure. */ });
}

async function release() {
    if (!settings.enabled || releasing) return;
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
    if (!settings.enabled) return;
    const { signal } = session;
    let next;
    try { next = await api.capabilities(signal); }
    catch { return; } // Offline: leave both existing controls and user selections intact.
    if (signal.aborted || !validCapabilities(next)) return;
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

function galleryComic(message) {
    const info = branchRecord(message);
    if (info?.comicId && info.stripUrl && Array.isArray(message.extra.media) &&
        message.extra.media.some(item => item?.url === info.stripUrl)) return info;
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
        let record = galleryComic(message);
        if (!record && branchRecord(message)?.comicId) {
            reconcileMedia([message], { rendering: true });
            record = galleryComic(message);
        }
        const show = settings.enabled && Boolean(record?.comicId);
        decorate(row, show, active.has(row), () => choosePanel(row), panel => paint(row, panel), record?.layout);
    }
    if (studio?.dialog.open && galleryComic(locate(ctx, studio.binding)?.message)?.comicId !== studio.comicId) {
        studio.dialog.close();
    }
}

function bindRow(row) {
    if (!settings.enabled || !row.isConnected) return null;
    try {
        const ctx = context();
        const index = Number(row.getAttribute('mesid'));
        reconcileMedia([ctx.chat[index]]);
        const binding = createBinding(ctx, index);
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
    const comicId = galleryComic(locate(context(), binding)?.message)?.comicId;
    if (!comicId) return;
    opening = true;
    try {
        const comic = await api.comic(comicId, signal);
        if (signal.aborted || studio?.dialog.open ||
            galleryComic(locate(context(), binding)?.message)?.comicId !== comicId) return;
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
async function saveVerified(ctx, binding, message, signal, { check, readOnly, resolve = locate } = {}) {
    const { groupId } = ctx;
    const current = () => !signal.aborted && context().groupId === groupId && resolve(context(), binding)?.message === message;
    if (!current() || (!readOnly && !ctx.saveChat)) return false;
    let timer;
    try {
        const timeout = new Promise(resolve => { timer = setTimeout(() => resolve(false), 60000); });
        if (!readOnly && await Promise.race([ctx.saveChat(), timeout]) === false) return false;
        if (!current()) return false;
        const chat = await Promise.race([api.savedChat(ctx, binding, signal), timeout]);
        if (!Array.isArray(chat) || !current()) return false;
        const saved = resolve({ ...ctx, chat }, binding)?.message;
        if (!saved) return false;
        const matches = extra => {
            const info = extra?.storyDirector;
            if (info?.messageUid !== binding.messageUid) return false;
            return !check || check(extra);
        };
        const swipe = saved.swipe_info?.[saved.swipe_id ?? 0];
        if (message.swipe_info?.[message.swipe_id ?? 0] && !swipe) return false;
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
        if (panel || video) reconcileMedia([target.message]);
        const comicId = galleryComic(target.message)?.comicId;
        if ((panel || video) && (!comicId || (video && video.comicId !== comicId))) return;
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
            if (galleryComic(locate(context(), binding)?.message)?.comicId !== comicId) return;
            const original = view?.settings ?? await api.comic(comicId, signal);
            style = { ...settings, layout: original.layout ?? '3panel', style: original.style };
        }
        const ctx = context();
        const current = locate(ctx, binding);
        if (signal.aborted || (view && !view.dialog.open)) return;
        if (!current || current.message !== target.message || galleryComic(current.message)?.comicId !== comicId) {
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
    if (deleted) {
        reconcileMedia([message]);
        if (removalQueue(ctx).entries.some(item => matchesRemoval(job, item))) {
            scheduleRecovery();
            return;
        }
    } else syncMesToSwipe(index);
    const row = rowFor(index);
    if (row && added) ctx.appendMediaToMessage(message, jQuery(row), SCROLL_BEHAVIOR.KEEP);
    const url = job.kind === 'video' ? job.result.videoUrl : job.result.stripUrl;
    const check = extra => attachmentState(extra, job) === (deleted ? 'deleted' : 'attached') &&
        extra.storyDirector.attachedUrls?.includes(url) && (!deleted || extra.storyDirector.dismissedUrls?.includes(url));
    if (!await saveVerified(ctx, job.binding, message, signal, { check, readOnly: deleted })) {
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
    acknowledge(job, signal);
    if (deleted) return;
    if (view?.dialog.open) {
        if (job.kind === 'video') view.dialog.close();
        else {
            view.reset(job.result.comic, panel);
            task.view = undefined;
        }
    }
}

function acknowledge(job, signal) {
    api.ack(job.jobId, signal).catch(() => {
        if (!signal.aborted && locate(context(), job.binding)) scheduleRecovery();
    });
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

// Keep only removal intent in tab storage, never a copy of the message or chat.
const removalQueues = new Map();
const removalChecks = new Map();
const retryDelays = [1000, 3000, 10000];
const removalKey = 'storyDirector.pendingDeletions';
const groupPrefix = removalKey + '.group.';

function removalQueue({ groupId }) {
    // Single and group chats can share a filename and an avatar.
    const key = groupId == null ? removalKey : groupPrefix + groupId;
    if (removalQueues.has(key)) return removalQueues.get(key);
    const queue = { key, entries: [] };
    try {
        const stored = JSON.parse(sessionStorage.getItem(key) ?? '[]');
        queue.entries = stored.filter(item => typeof item?.chatId === 'string' && typeof item.characterAvatar === 'string' &&
            typeof item.messageUid === 'string' && Number.isInteger(item.swipeId) && item.swipeId >= 0 &&
            isGeneratedUrl(item.url) && Array.isArray(item.jobIds) && item.jobIds.every(id => typeof id === 'string'));
    } catch { /* Storage may be unavailable. Keep retrying in memory. */ }
    removalQueues.set(key, queue);
    return queue;
}

// Job bindings do not contain a group ID. A pending deletion in another
// group must still block delivery of that exact job after a tab reload.
try {
    for (let i = 0; i < sessionStorage.length; i++) {
        const key = sessionStorage.key(i);
        if (key === removalKey) removalQueue({});
        else if (key?.startsWith(groupPrefix)) removalQueue({ groupId: key.slice(groupPrefix.length) });
    }
} catch { /* The in-memory queues remain available. */ }

function pendingRemovals() {
    return Array.from(removalQueues.values()).flatMap(queue => queue.entries);
}

function storeRemovals({ key, entries }) {
    try {
        if (entries.length) sessionStorage.setItem(key, JSON.stringify(entries));
        else sessionStorage.removeItem(key);
    } catch { /* Storage may be unavailable. */ }
}

// Job delivery tolerates a renumbered swipe. Never replay a deletion onto one.
function removalTarget(ctx, binding) {
    const target = locate(ctx, binding);
    if (!target || (target.message.swipe_id ?? 0) !== binding.swipeId) return null;
    const snapshot = target.message.swipe_info?.[binding.swipeId]?.extra?.storyDirector;
    return snapshot && snapshot.messageUid !== binding.messageUid ? null : target;
}

function matchesRemoval(job, entry) {
    const url = job.kind === 'video' ? job.result?.videoUrl : job.result?.stripUrl;
    return entry.url === url && entry.jobIds.includes(job.jobId) && sameTarget(entry, job.binding);
}

function removalSaved(extra, message, entries) {
    const info = extra.storyDirector;
    const active = message.extra.storyDirector;
    return info.comicId === active.comicId && info.stripUrl === active.stripUrl && info.layout === active.layout &&
        entries.every(({ url, jobIds }) => info.attachedUrls?.includes(url) && info.dismissedUrls?.includes(url) &&
            jobIds.every(id => info.jobIds?.includes(id)) && !extra.media?.some(item => item?.url === url) &&
            info.stripUrl !== url && info.videoUrl !== url && !info.comics?.some(comic => comic.stripUrl === url));
}

// One check per active message. Re-resolve the original binding on every attempt,
// including after a timeout. A chat change leaves the entry for a later visit.
async function verifyRemovals(entries, attempt = 0, readOnly = false) {
    const binding = entries[0];
    const ctx = context();
    const queue = removalQueue(ctx);
    const target = removalTarget(ctx, binding);
    if (!settings.enabled || !target || !queue.entries.includes(binding)) return;
    const { message } = target;
    const { signal } = session;
    clearTimeout(removalChecks.get(binding)?.timer);
    const check = {};
    removalChecks.set(binding, check);
    const saved = await saveVerified(ctx, binding, message, signal, {
        check: extra => removalSaved(extra, message, entries), readOnly, resolve: removalTarget,
    });
    if (removalChecks.get(binding) !== check) return;
    removalChecks.delete(binding);
    if (signal.aborted || removalQueue(context()) !== queue || removalTarget(context(), binding)?.message !== message) return;
    if (saved) {
        queue.entries = queue.entries.filter(item => !entries.includes(item));
        storeRemovals(queue);
        recover(entries);
    } else if (attempt < retryDelays.length) {
        check.timer = setTimeout(() => verifyRemovals(entries, attempt + 1), retryDelays[attempt]);
        removalChecks.set(binding, check);
    }
}

function reconcileMedia(messages, { url, nativeSave, loading, rendering } = {}) {
    const ctx = context();
    const queue = removalQueue(ctx);
    const changed = new Set();
    for (const message of messages) {
        if (!message?.extra?.storyDirector) continue;
        syncDeletedMedia(message, url, { onRemoved(urls) {
            const binding = mediaBinding(ctx, message);
            if (removalTarget(ctx, binding)?.message !== message) return;
            for (const removed of urls) {
                if (queue.entries.some(item => sameTarget(item, binding) && item.url === removed)) continue;
                const jobIds = [...(message.extra.storyDirector.jobIds ?? [])];
                queue.entries.push({ ...binding, url: removed, jobIds });
            }
            changed.add(message);
        } });
    }
    if (changed.size) storeRemovals(queue);
    if (!settings.enabled || (!loading && !changed.size)) return;
    const batches = new Map();
    for (const entry of queue.entries) {
        const target = removalTarget(ctx, entry);
        if (!target || (!loading && !changed.has(target.message))) continue;
        if (!batches.has(target.message)) batches.set(target.message, []);
        batches.get(target.message).push(entry);
    }
    for (const [message, entries] of batches) {
        if (loading) {
            const before = message.extra.media?.length;
            if (!syncDeletedMedia(message, undefined, { pending: entries })) continue;
            if (before !== message.extra.media?.length) {
                const row = rowFor(ctx.chat.indexOf(message));
                if (row) ctx.appendMediaToMessage(message, jQuery(row), SCROLL_BEHAVIOR.KEEP);
            }
        }
        if (nativeSave) {
            // The event precedes ST's own save. Let that write finish first.
            clearTimeout(removalChecks.get(entries[0])?.timer);
            const timer = setTimeout(() => verifyRemovals(entries, 0, true), 0);
            removalChecks.set(entries[0], { timer });
        } else verifyRemovals(entries);
    }
    if (changed.size && !loading && !rendering) renderRows();
}

function scheduleRecovery() {
    clearTimeout(recoveryTimer);
    const { chatId, groupId } = context();
    recoveryTimer = setTimeout(() => {
        if (context().chatId === chatId && context().groupId === groupId) recover();
    }, 5000);
}

async function recover(verified) {
    const { chatId, groupId } = context();
    if (!settings.enabled || !chatId) return;
    const { signal } = session;
    const current = () => !signal.aborted && context().chatId === chatId && context().groupId === groupId;
    // A delayed response can describe jobs already acknowledged by a newer check.
    const waiting = pendingRemovals();
    try {
        const { jobs } = await api.pending(chatId, signal);
        if (!current()) return;
        const blocked = [...waiting, ...pendingRemovals()];
        for (const job of jobs) {
            if (job.acked || !locate(context(), job.binding)) continue;
            if (verified) {
                const entry = verified.find(item => matchesRemoval(job, item));
                if (entry && job.state === 'completed' && !tasks.has(job.jobId) && removalTarget(context(), entry)) {
                    acknowledge(job, signal);
                }
                continue;
            }
            if (blocked.some(item => matchesRemoval(job, item))) continue;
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
    for (const check of removalChecks.values()) clearTimeout(check.timer);
    removalChecks.clear();
    reconcileMedia(context().chat, { loading: true });
    if (!settings.enabled) return;
    renderRows();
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
    if (isGeneratedUrl(url)) reconcileMedia(context().chat, { url, nativeSave: true });
});
eventSource.on(eventTypes.POPUP_CLOSED, popup => {
    if (!popup?.value || !popup.inputResults?.has('delete_media_files_checkbox')) return;
    // A kept file or a failed server delete emits no media event.
    const { chat, chatId, characterId, groupId } = context();
    setTimeout(() => {
        const ctx = context();
        if (ctx.chat === chat && ctx.chatId === chatId && ctx.characterId === characterId && ctx.groupId === groupId) {
            reconcileMedia(chat);
        }
    }, 0);
});
eventSource.on(eventTypes.MESSAGE_UPDATED, index => {
    const { chat } = context();
    reconcileMedia(Number.isInteger(index) ? [chat[index]] : chat, { rendering: true });
    if (settings.enabled) renderRows();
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
    eventTypes.USER_MESSAGE_RENDERED, eventTypes.MESSAGE_DELETED]) {
    eventSource.on(type, () => { if (settings.enabled) renderRows(); });
}
window.addEventListener('online', () => { syncCapabilities(); refreshChat(); });
// ST can insert a copied message without emitting a render event. Ignore streaming text changes.
const chatElement = document.getElementById('chat');
new MutationObserver(records => {
    const affected = new Set();
    let inserted = false;
    for (const { target, addedNodes, removedNodes } of records) {
        if (target === chatElement) {
            inserted ||= Array.from(addedNodes).some(node => node.matches?.('.mes'));
            continue;
        }
        // Keeping the server file skips MEDIA_ATTACHMENT_DELETED. ST redraws
        // the gallery after its save, so persist a corrected snapshot once.
        if (removedNodes?.length === 0 || !target.matches?.('.mes_media_wrapper')) continue;
        const row = target.closest('.mes[mesid]');
        if (row?.isConnected) affected.add(context().chat[Number(row.getAttribute('mesid'))]);
    }
    if (affected.size) reconcileMedia(affected);
    if (inserted && settings.enabled) renderRows();
}).observe(chatElement, { childList: true, subtree: true });
setInterval(() => {
    for (const task of tasks.values()) update(task);
}, 1000);
setInterval(() => {
    if (settings.enabled && !document.hidden && document.querySelector('.sdr-quick[open], #story-director-settings .inline-drawer-content')?.getClientRects().length) {
        refreshHealth();
    }
}, 15000);
