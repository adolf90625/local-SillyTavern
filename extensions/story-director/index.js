import { syncMesToSwipe } from '../../../../script.js';
import { IMAGE_OVERSWIPE, SCROLL_BEHAVIOR } from '../../../constants.js';
import { api, ApiError, chinese } from './api.js';
import {
    attachmentState, attachResult, branchRecord, comicRequest, createBinding, defaults,
    galleryComics, isGeneratedUrl, locate, matchesRemovalChat, mediaBinding, pickComic,
    sameJson, sameTarget, syncArtwork, syncDeletedMedia,
} from './binding.js';
import { createProgress, decorate, mountControls, openComicPicker, openStudio, showIssue } from './ui.js';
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
const selections = new WeakMap();
let config = fallbackCapabilities;
reconcile(settings, config);
let session = new AbortController();
let studio;
let picker;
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
        if (value) {
            syncCapabilities();
            refreshChat();
        } else resetRemovalChecks();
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
    if (info?.comicId && galleryComics(message).some(c => c.stripUrl === info.stripUrl && c.comicId === info.comicId)) return info;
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
        if (branchRecord(message)) reconcileMedia([message], { rendering: true });
        const record = galleryComic(message);
        const ambiguous = !record && galleryComics(message).length > 1;
        decorate(row, settings.enabled && Boolean(record || ambiguous), active.has(row),
            () => choosePanel(row), panel => paint(row, panel), ambiguous ? 'pick' : record?.layout);
    }
    if (picker?.dialog.open && (!settings.enabled || dismissalUnavailable || removalTarget(ctx, picker.binding)?.message !== picker.message ||
        galleryComics(picker.message).length < 2 || galleryComic(picker.message))) picker.dialog.close();
    if (studio?.dialog.open && (dismissalUnavailable ||
        galleryComic(locate(ctx, studio.binding)?.message)?.comicId !== studio.comicId)) {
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
    const chat = context().chat;
    if (dismissalLoad) await dismissalLoad;
    if (dismissalLoad || context().chat !== chat) return;
    if (dismissalUnavailable) return toastr.warning('暂时无法核对已删除的作品，请稍后重试。');
    if (opening || studio?.dialog.open || picker?.dialog.open) return;
    const binding = bindRow(row);
    if (!binding) return;
    const { signal } = session;
    const message = removalTarget(context(), binding)?.message;
    if (!message) return;
    const comicId = galleryComic(message)?.comicId;
    const current = () => {
        const target = removalTarget(context(), binding);
        return !signal.aborted && !dismissalLoad && !dismissalUnavailable && row.isConnected &&
            target?.message === message && target.index === Number(row.getAttribute('mesid')) &&
            galleryComic(message)?.comicId === comicId;
    };
    opening = true;
    try {
        if (!await checkComicSources([message], signal) || !current()) return;
        if (!comicId) {
            const comics = galleryComics(message);
            if (comics.length < 2) return;
            const dialog = openComicPicker(comics, choice => {
                if (!current()) return;
                const before = structuredClone(message);
                if (!pickComic(message, choice.stripUrl)) return;
                syncMesToSwipe(Number(row.getAttribute('mesid')));
                selections.set(message, { before, after: structuredClone(message) });
                renderRows();
                choosePanel(row);
            });
            picker = { dialog, binding, message };
            dialog.addEventListener('close', () => { if (picker?.dialog === dialog) picker = undefined; }, { once: true });
            return;
        }
        const comic = await api.comic(comicId, signal);
        if (!current() || studio?.dialog.open) return;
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

// ST migrates rendered messages and exposes non-enumerable compatibility
// getters. Unrendered rows and swipe snapshots can still have plain keys.
function hasLegacyMedia(extra) {
    return extra && (Array.isArray(extra.image_swipes) ||
        ['file', 'image', 'video'].some(key => Object.prototype.propertyIsEnumerable.call(extra, key)));
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);

function completeSwipes(message) {
    return Array.isArray(message?.swipes) && typeof message.swipe_id === 'number' &&
        Array.isArray(message.swipe_info) && message.swipes.every((text, i) =>
            typeof text === 'string' && isPlainObject(message.swipe_info[i]));
}

// Rendering runs ensureSwipes and, only after a repair, syncMesToSwipe.
// Reproduce that transition on a saved copy, never on the live chat.
function backfillSwipes(ctx, message) {
    if (!Array.isArray(message.swipes)) message.swipes = [message.mes ?? ''];
    if (typeof message.swipe_id !== 'number') message.swipe_id = 0;
    if (!Array.isArray(message.swipe_info)) message.swipe_info = [];
    const { swipes, swipe_info, swipe_id, send_date, gen_started, gen_finished } = message;
    const dates = { send_date, gen_started, gen_finished };
    for (let i = 0; i < swipes.length; i++) {
        if (typeof swipes[i] !== 'string') swipes[i] = '';
        if (!isPlainObject(swipe_info[i])) swipe_info[i] = { ...dates, extra: {} };
    }
    if (typeof swipes[swipe_id] !== 'string') return;
    // A pristine greeting keeps the original macros in its candidate text.
    if (ctx.chatMetadata?.tainted || ctx.chat.length > 1) swipes[swipe_id] = message.mes;
    Object.assign(swipe_info[swipe_id], dates, { extra: structuredClone(message.extra) });
}

function normalizeLoadedMessage(ctx, message, local) {
    const active = message.swipe_id ?? 0;
    const swipe = message.swipe_info?.[active];
    const migrate = hasLegacyMedia(message.extra) && !hasLegacyMedia(local?.extra);
    const migrateSwipe = hasLegacyMedia(swipe?.extra) && !hasLegacyMedia(local?.swipe_info?.[active]?.extra);
    const rendered = !message.is_user && !message.extra?.isSmallSys &&
        !completeSwipes(message) && completeSwipes(local);
    if (!migrate && !migrateSwipe && !rendered) return message;
    const copy = structuredClone(message);
    if (migrate) ctx.ensureMessageMediaIsArray(copy);
    if (migrateSwipe) ctx.ensureMessageMediaIsArray(copy.swipe_info[active]);
    if (rendered) backfillSwipes(ctx, copy);
    return copy;
}

function savedHeader(first, groupId) {
    if (!first || Object.hasOwn(first, 'mes')) return null;
    if (!Object.hasOwn(first, 'chat_metadata')) {
        const named = Object.hasOwn(first, 'user_name') || Object.hasOwn(first, 'character_name');
        return groupId == null && named ? first : null;
    }
    if (first.chat_metadata !== null && !isPlainObject(first.chat_metadata)) {
        throw new Error('Invalid chat metadata');
    }
    return first;
}

async function readSavedChat(ctx, binding, signal) {
    const chat = await api.savedChat(ctx, binding, signal);
    if (!Array.isArray(chat) || !chat.every(isPlainObject)) {
        throw new Error('Invalid chat response');
    }
    // The chat file can start with a header that ST removes from ctx.chat.
    const header = savedHeader(chat[0], ctx.groupId);
    const rows = header ? chat.slice(1) : chat;
    return { header, messages: rows.map((row, i) => normalizeLoadedMessage(ctx, row, ctx.chat[i])) };
}

function sameHeader(ctx, { header }) {
    if (!header) return true;
    const saved = header.chat_metadata ?? {};
    const metadata = ctx.chatMetadata ?? {};
    // Only a missing identifier is generated on load. Compare every other field.
    if (!saved.integrity && typeof metadata.integrity === 'string' && metadata.integrity.length) {
        return sameJson({ ...saved, integrity: metadata.integrity }, metadata);
    }
    return sameJson(saved, metadata);
}

// Pending artwork stays visible while a skipped save is retried. Keep this state
// off the wire so a later native save cannot turn a failed write into a deletion.
const unverified = new WeakMap();
const resultUrl = job => job.kind === 'video' ? job.result?.videoUrl : job.result?.stripUrl;

async function checkComicSources(messages, signal, recovering = false) {
    const ctx = context();
    const { chat, chatId, groupId } = ctx;
    const sources = [];
    for (const message of messages) {
        const comics = galleryComics(message);
        if (comics.length) sources.push({ message, comics, binding: mediaBinding(ctx, message) });
    }
    if (!sources.length) return true;
    const current = () => !signal.aborted && !dismissalLoad && !dismissalUnavailable &&
        context().chat === chat && context().chatId === chatId && context().groupId === groupId;
    const unknown = () => {
        if (current()) toastr.warning('暂时无法核对聊天中的作品，请刷新聊天后重试。');
        return false;
    };
    let disk;
    try { disk = await readSavedChat(ctx, sources[0].binding, signal); }
    catch { return unknown(); }
    if (!current()) return false;
    let stale, unsaved, pendingJobs;
    for (const { message, binding, comics } of sources) {
        if (removalTarget(ctx, binding)?.message !== message) return false;
        const saved = removalTarget({ ...ctx, chat: disk.messages }, binding)?.message;
        if (!saved) return unknown();
        const { media, storyDirector: info } = saved.extra;
        if (media != null && !Array.isArray(media)) return unknown();
        const removed = [];
        for (const { stripUrl: url } of comics) {
            if (info.dismissedUrls?.includes(url)) removed.push({ url });
            else if (media?.some(item => item?.url === url)) continue;
            else if (info.attachedUrls?.includes(url)) removed.push({ url });
            else if (unverified.get(message)?.has(url)) unsaved = true;
            else {
                // Legacy history is evidence only after excluding a still-pending first save.
                try { pendingJobs ??= (await api.pending(chatId, signal)).jobs; }
                catch { return unknown(); }
                if (!current() || removalTarget(context(), binding)?.message !== message) return false;
                if (!Array.isArray(pendingJobs)) return unknown();
                if (pendingJobs.some(job => !job.acked && resultUrl(job) === url && locate(ctx, job.binding)?.message === message)) {
                    unsaved = true;
                } else if (info.stripUrl === url || info.comics?.some(c => c?.stripUrl === url)) {
                    removed.push({ url });
                } else {
                    // A bare ID might belong to a different image on the same message.
                    let prior;
                    for (const id of info.jobIds ?? []) {
                        if (!validJobId(id) || !message.extra.storyDirector.jobIds?.includes(id)) continue;
                        let job;
                        try { job = await api.job(id, signal); } catch { return unknown(); }
                        if (!current() || removalTarget(context(), binding)?.message !== message) return false;
                        if (job.jobId === id && job.acked && resultUrl(job) === url && locate(ctx, job.binding)?.message === message) {
                            prior = true;
                            break;
                        }
                    }
                    if (!prior) return unknown();
                    removed.push({ url });
                }
            }
        }
        if (removed.length && syncDeletedMedia(message, undefined, { pending: removed })) {
            stale ??= message;
            redrawGallery(ctx, message);
        }
    }
    if (stale) {
        warnStale(stale);
        renderRows();
        return false;
    }
    if (unsaved && !recovering) {
        toastr.warning('作品尚未保存，请保留此页面，等待重新挂载后再操作。');
        return false;
    }
    return true;
}

// Only an absent endpoint permits a legacy whole-chat save. A missing chat
// or job on a patch-capable server is a resource error.
async function patchOrSave(ctx, body, signal, current, guard, message) {
    if (api.patchChat) {
        try {
            const reply = await api.patchChat(body, signal, ctx.groupId);
            return reply?.ok === true ? reply.status : false;
        } catch (error) {
            // A dropped response can still mean the server wrote the patch.
            if (error.status === 0 && api.savedChat) return 'verify';
            if (!missingRoute(error) || ['chat_not_found', 'not_found'].includes(error.code)) throw error;
        }
    }
    if (!current() || !ctx.saveChat || !api.savedChat) return false;
    const disk = await readSavedChat(ctx, body.binding, signal);
    if (!current()) return false;
    const action = guard(disk);
    if (action === 'clean') return 'clean';
    if (!sameHeader(context(), disk) || !action) {
        warnStale(message);
        return false;
    }
    return await ctx.saveChat() !== false && 'saved';
}

// Verify the live target again after every asynchronous boundary, including
// silent failures and lost responses. A retry can be entirely read-only.
async function saveVerified(ctx, binding, message, signal, { check, patch, guard, resolve = locate, valid = () => true } = {}) {
    const { groupId, chat } = ctx;
    let timer, expired = false;
    const current = () => !expired && !signal.aborted && context().groupId === groupId && context().chat === chat &&
        resolve(context(), binding)?.message === message && valid();
    if (!current()) return false;
    try {
        const timeout = new Promise(resolve => {
            timer = setTimeout(() => { expired = true; resolve(false); }, 60000);
        });
        if (patch) {
            const result = await Promise.race([patchOrSave(ctx, patch, signal, current, guard, message), timeout]);
            if (!result || !current()) return false;
            if (patch.op === 'attach' && result === 'dismissed') return 'dismissed';
            if (result === 'clean') return true;
            if (!api.savedChat) return ['bound', 'already_bound', 'attached', 'already_attached'].includes(result);
        }
        const disk = await Promise.race([readSavedChat(ctx, binding, signal), timeout]);
        if (!disk || !current()) return false;
        const saved = resolve({ ...ctx, chat: disk.messages }, binding)?.message;
        if (!saved) return false;
        if (patch?.op === 'bind' && (!sameHeader(context(), disk) || !sameJson(chat, disk.messages))) {
            warnStale(message);
            return false;
        }
        const matches = extra => extra?.storyDirector?.messageUid === binding.messageUid && (!check || check(extra));
        const swipe = saved.swipe_info?.[saved.swipe_id ?? 0];
        if (message.swipe_info?.[message.swipe_id ?? 0] && !swipe) return false;
        if (!matches(message.extra) || !matches(saved.extra) || (swipe && !matches(swipe.extra))) return false;
        if (patch?.op === 'dismiss') {
            // The host may leave the old gallery cursor after splicing an item.
            for (const [local, remote] of [[message.extra, saved.extra],
                [message.swipe_info?.[binding.swipeId]?.extra, swipe?.extra]]) {
                if (!local || !remote) continue;
                // A native last-item deletion can drop the array or leave its inline flag.
                if (remote.media?.length === 0 && (local.media === undefined || local.media?.length === 0)) {
                    local.media ??= [];
                    if (remote.inline_image === undefined) delete local.inline_image;
                }
                if (sameJson(local.media, remote.media)) local.media_index = remote.media_index;
            }
        }
        if ((patch?.op === 'attach' || patch?.op === 'dismiss') &&
            (!sameHeader(context(), disk) || !samePageMessages(chat, disk.messages, message))) {
            warnMerged();
        }
        return true;
    } catch (error) {
        if (!signal.aborted && error.status === 409) warnStale(message);
        return false;
    } finally {
        clearTimeout(timer);
    }
}

function samePageMessages(chat, disk, message) {
    if (sameJson(chat, disk)) return true;
    // A manual pick is local UI state. Require both exact snapshots.
    const selection = selections.get(message);
    return selection && sameJson(message, selection.after) &&
        sameJson(chat.with(chat.indexOf(message), selection.before), disk);
}

async function ensureBinding(ctx, binding, message, signal) {
    const { chat, groupId } = ctx;
    const current = () => !signal.aborted && context().chat === chat && context().groupId === groupId &&
        !writeBlocked(context()) && locate(context(), binding)?.message === message;
    const disk = api.savedChat && await readSavedChat(ctx, binding, signal);
    if (!current()) return false;
    const { messageIndex, swipeId, messageUid } = binding;
    const info = message.extra.storyDirector;
    const saved = disk?.messages[messageIndex];
    const empty = disk && !disk.header && !disk.messages.length;
    if (disk && !empty && (!sameHeader(context(), disk) || disk.messages.length !== chat.length)) {
        warnStale(message);
        return false;
    }
    if (saved?.extra?.storyDirector?.messageUid === messageUid) {
        if (samePageMessages(chat, disk.messages, message) &&
            removalTarget({ ...ctx, chat: disk.messages }, binding)?.index === messageIndex) return true;
        warnStale(message);
        return false;
    }
    // Only the freshly allocated identity may differ before a bind.
    const fields = { messageUid, sourceDate: message.send_date == null ? null : String(message.send_date), sourceSwipeId: swipeId };
    if (empty && !sameJson(info, fields)) return false;
    if (saved) {
        const expected = structuredClone(saved);
        expected.extra ??= {};
        if (expected.extra.storyDirector || !sameJson(info, fields)) {
            warnStale(message);
            return false;
        }
        expected.extra.storyDirector = fields;
        const snapshot = expected.swipe_info?.[swipeId];
        if (snapshot && !snapshot.extra?.storyDirector && sameJson(message.swipe_info?.[swipeId]?.extra?.storyDirector, fields)) {
            (snapshot.extra ??= {}).storyDirector = fields;
        }
        if (!sameJson(chat, disk.messages.with(messageIndex, expected))) {
            warnStale(message);
            return false;
        }
    }
    const swipe = message.swipe_info?.[swipeId];
    if (swipe) {
        swipe.extra ??= {};
        if (swipe.extra.storyDirector && swipe.extra.storyDirector.messageUid !== messageUid) return false;
        Object.assign(swipe.extra.storyDirector ??= {}, fields);
    }
    const patch = { op: 'bind', binding, expected: { mes: message.mes, send_date: fields.sourceDate } };
    const after = empty ? structuredClone(chat) : disk?.messages.with(messageIndex, structuredClone(message));
    return saveVerified(ctx, binding, message, signal, { patch, valid: current, guard: latest =>
        disk && sameJson(latest, disk) && sameJson(chat, after) });
}

async function submit(binding, options) {
    const { view, video, panel } = options;
    const { signal } = session;
    if (dismissalLoad) await dismissalLoad;
    // Binding a row can itself discover a native gallery deletion. Let that
    // check finish before a reroll attempts to persist the same message.
    const checks = removalQueue(context()).entries.map(entry => removalChecks.get(entry)?.done).filter(Boolean);
    if (checks.length && !(await Promise.all(checks)).every(Boolean)) return;
    if (signal.aborted || dismissalLoad || !settings.enabled || (view && !view.dialog.open) || staleChat(context())) return;
    if (dismissalUnavailable && (video || panel)) return toastr.warning('暂时无法核对已删除的作品，请稍后重试。');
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
        if (panel || video) {
            if (dismissalLoad || dismissalUnavailable || !await checkComicSources([target.message], signal) ||
                signal.aborted || dismissalLoad || dismissalUnavailable || (view && !view.dialog.open) ||
                galleryComic(removalTarget(context(), binding)?.message)?.comicId !== comicId) return;
        }
        if (!panel && !video && !target.message.mes?.trim()) return toastr.warning('这一楼还没有可画的文字。');
        let style = settings;
        if (panel) {
            const original = view?.settings ?? await api.comic(comicId, signal);
            style = { ...settings, layout: original.layout ?? '3panel', style: original.style };
        }
        // Check freshness after all potentially slow manifest and health requests.
        if (signal.aborted || (view && !view.dialog.open) || ((panel || video) && (dismissalLoad || dismissalUnavailable))) return;
        if (writeBlocked(context())) return;
        binding = { ...binding, messageIndex: target.index };
        if (!await ensureBinding(context(), binding, target.message, signal).catch(() => false)) {
            if (!signal.aborted && !staleChat(context())) {
                toastr.warning('无法核对已保存的聊天，请刷新后重试。');
                scheduleRecovery();
            }
            return;
        }
        const ctx = context();
        const current = locate(ctx, binding);
        if (signal.aborted || (view && !view.dialog.open) || ((panel || video) && (dismissalLoad || dismissalUnavailable))) return;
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
    if (dismissalLoad) await dismissalLoad;
    if (signal.aborted || dismissalLoad || dismissalUnavailable || pendingRemovals().some(item => matchesRemoval(job, item))) return;
    const ctx = context();
    // Do not bypass a pending removal or a previous freshness conflict.
    if (writeBlocked(ctx)) return;
    const before = structuredClone(locate(ctx, job.binding)?.message);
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
    } else {
        // The server migrates the active snapshot too. Preserve its own legacy
        // attachments in the local gallery without changing the retry baseline.
        syncArtwork(message, normalizeLoadedMessage(ctx, before), () => syncMesToSwipe(index));
        // A video leaves a manual comic pick local. Apply the same video to the
        // exact pre-pick copy so the next comparison still checks every field.
        const selection = selections.get(message);
        if (job.kind === 'video' && selection && sameJson(before, selection.after)) {
            const baseline = structuredClone(selection.before);
            const shadow = { ...ctx, chat: ctx.chat.with(index, baseline) };
            if (attachResult(shadow, job)) {
                const swipe = baseline.swipe_info?.[baseline.swipe_id ?? 0];
                if (swipe) syncArtwork(baseline, normalizeLoadedMessage(ctx, selection.before), () => {
                    swipe.extra = structuredClone(baseline.extra);
                });
                selections.set(message, { before: baseline, after: structuredClone(message) });
            }
        }
    }
    const row = rowFor(index);
    if (row && added) ctx.appendMediaToMessage(message, jQuery(row), SCROLL_BEHAVIOR.KEEP);
    const url = resultUrl(job);
    const check = extra => attachmentState(extra, job) === (deleted ? 'deleted' : 'attached') &&
        extra.storyDirector.attachedUrls?.includes(url) && (!deleted || extra.storyDirector.dismissedUrls?.includes(url));
    // An already persisted result may only be waiting for its job ACK.
    const pending = unverified.get(message) ?? new Map();
    if (!deleted && !pending.has(url)) {
        pending.set(url, { before, after: structuredClone(message) });
        unverified.set(message, pending);
    }
    let verified = !added && await saveVerified(ctx, job.binding, message, signal, { check });
    if (!verified && writeBlocked(ctx)) return;
    if (!verified && !deleted) {
        const change = pending.get(url);
        verified = await saveVerified(ctx, job.binding, message, signal, {
            check, patch: { op: 'attach', jobId: job.jobId, binding: job.binding },
            valid: () => !writeBlocked(context()) && check(message.extra),
            guard: disk => sameJson(message, change.after) && sameJson(disk.messages, ctx.chat.with(index, change.before)),
        });
    }
    if (!verified) {
        if (!signal.aborted && !staleChat(ctx)) scheduleRecovery();
        return;
    }
    pending.delete(url);
    if (verified === 'dismissed') {
        if (syncDeletedMedia(message, undefined, { pending: [{ url }] })) redrawGallery(ctx, message);
        warnStale(message);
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

// Retain only the target and asset identifiers. Tab storage also covers older servers.
const removalQueues = new Map();
const removalChecks = new Map();
const dismissalPosts = new WeakMap();
const staleMessages = new WeakSet();
let dismissalLoad;
let dismissalUnavailable = false;
let lastRemovalWarning = -Infinity;
const retryDelays = [1000, 3000, 10000];
const removalKey = 'storyDirector.pendingDeletions';
const groupPrefix = removalKey + '.group.';

function validRemoval(item) {
    return typeof item?.chatId === 'string' && item.chatId && typeof item.characterAvatar === 'string' &&
        typeof item.messageUid === 'string' && /^[\w-]{1,128}$/.test(item.messageUid) &&
        Number.isSafeInteger(item.swipeId) && item.swipeId >= 0 && isGeneratedUrl(item.url) &&
        Array.isArray(item.jobIds) && item.jobIds.every(validJobId);
}

function validJobId(id) {
    return typeof id === 'string' && /^sdj-[\w-]{1,80}$/.test(id);
}

function removalQueue({ groupId }) {
    // Single and group chats can share a filename and an avatar.
    const key = groupId == null ? removalKey : groupPrefix + groupId;
    if (removalQueues.has(key)) return removalQueues.get(key);
    const queue = { key, groupId: groupId == null ? undefined : String(groupId), entries: [] };
    try {
        const stored = JSON.parse(sessionStorage.getItem(key) ?? '[]');
        queue.entries = stored.filter(validRemoval);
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

function dismissalBody({ groupId }, { chatId, characterAvatar, messageUid, swipeId, url, jobIds }) {
    const binding = { chatId, characterAvatar, messageUid, swipeId };
    if (groupId != null) binding.groupId = groupId;
    const comicId = url.startsWith('/user/images/') && url.split('/').at(-2);
    return { binding, url, jobIds: jobIds.slice(-512), ...(comicId && { comicId }) };
}

// Start a keepalive write before the native save. The tab may close before
// verification, and a later ACK must never overtake this POST.
function backUpRemoval(queue, entry) {
    if (!api.dismiss || dismissalPosts.has(entry)) return;
    const post = Promise.resolve().then(() => api.dismiss(dismissalBody(queue, entry)))
        .catch(() => { dismissalPosts.delete(entry); });
    dismissalPosts.set(entry, post);
}

function importDismissals(chatId, records) {
    const changed = new Set();
    for (const record of records) {
        if (record?.binding?.chatId !== chatId) continue;
        const { groupId, characterAvatar, messageUid, swipeId } = record.binding;
        if (groupId != null && typeof groupId !== 'string') continue;
        const item = { chatId, characterAvatar, messageUid, swipeId, url: record.url, jobIds: record.jobIds ?? [] };
        if (!validRemoval(item)) continue;
        const queue = removalQueue({ groupId });
        const known = queue.entries.find(e => sameTarget(e, item) && e.url === item.url);
        if (known) known.jobIds = [...new Set([...known.jobIds, ...item.jobIds])];
        else queue.entries.push(item);
        const entry = known ?? item;
        if (!dismissalPosts.has(entry)) dismissalPosts.set(entry, Promise.resolve());
        changed.add(queue);
    }
    for (const queue of changed) storeRemovals(queue);
}

// Job delivery tolerates a renumbered swipe. Never replay a deletion onto one.
function removalTarget(ctx, binding) {
    const target = locate(ctx, binding);
    if (!target || (target.message.swipe_id ?? 0) !== binding.swipeId) return null;
    const snapshot = target.message.swipe_info?.[binding.swipeId]?.extra?.storyDirector;
    return snapshot && snapshot.messageUid !== binding.messageUid ? null : target;
}

function matchesRemoval(job, entry) {
    return entry.url === resultUrl(job) && (!entry.jobIds.length || entry.jobIds.includes(job.jobId)) && sameTarget(entry, job.binding);
}

function removalSaved(extra, message, entries) {
    const info = extra.storyDirector;
    const active = message.extra.storyDirector;
    return info.comicId === active.comicId && info.stripUrl === active.stripUrl && info.layout === active.layout &&
        entries.every(({ url, jobIds }) => info.attachedUrls?.includes(url) && info.dismissedUrls?.includes(url) &&
            jobIds.every(id => info.jobIds?.includes(id)) && !extra.media?.some(item => item?.url === url) &&
            info.stripUrl !== url && info.videoUrl !== url && !info.comics?.some(comic => comic.stripUrl === url));
}

// ST can reuse the chat array when loading new messages. Scope the warning
// and the write block to the actual stale page contents.
function staleChat(ctx) {
    return ctx.chat.some(message => staleMessages.has(message));
}

function writeBlocked(ctx) {
    return staleChat(ctx) || removalQueue(ctx).entries.some(entry => removalTarget(ctx, entry));
}

let mergedStale = false;

function warnMerged() {
    if (mergedStale) return;
    mergedStale = true;
    controls.setStale?.(true);
    toastr.warning('另一台设备已更新聊天，作品变更已安全合并到磁盘。发送消息、编辑正文或使用原生图库删除前，请先刷新聊天，以免覆盖新记录。');
}

function warnStale(message) {
    if (!mergedStale && !staleChat(context())) toastr.warning('聊天内容或作品已更新，工坊已暂停写入。请刷新聊天后再操作。');
    staleMessages.add(message);
}

function removedOnDisk(message, entries) {
    const swipe = message.swipe_info?.[message.swipe_id ?? 0];
    return [message.extra, swipe?.extra].every(extra => extra?.media == null ||
        (Array.isArray(extra.media) && entries.every(({ url }) => !extra.media.some(item => item?.url === url))));
}

// One check per active message. Re-resolve the original binding on every attempt,
// including after a timeout. A chat change leaves the entry for a later visit.
function verifyRemovals(entries, attempt = 0, readOnly = false) {
    const binding = entries[0];
    clearTimeout(removalChecks.get(binding)?.timer);
    const check = {};
    removalChecks.set(binding, check);
    check.done = checkRemovals(entries, check, attempt, readOnly);
    return check.done;
}

async function checkRemovals(entries, check, attempt, readOnly) {
    const binding = entries[0];
    const ctx = context();
    const queue = removalQueue(ctx);
    const target = removalTarget(ctx, binding);
    if (!target || !queue.entries.includes(binding)) {
        removalChecks.delete(binding);
        return;
    }
    const { message } = target;
    const { chat } = ctx;
    const { signal } = session;
    const current = () => removalChecks.get(binding) === check && !signal.aborted && context().chat === chat &&
        removalQueue(context()) === queue && removalTarget(context(), binding)?.message === message;
    let saved = false;
    let canRecover = false;
    try {
        const disk = await readSavedChat(ctx, binding, signal);
        if (!current()) return;
        const persisted = removalTarget({ ...ctx, chat: disk.messages }, binding);
        // Both copies may already be gone. ACK that outcome even on a stale
        // page, without letting job recovery write the stale chat afterwards.
        saved = Boolean(persisted && removedOnDisk(persisted.message, entries));
        canRecover = Boolean(persisted && matchesRemovalChat(chat, disk.messages, persisted.index, entries));
        if (!canRecover) {
            warnStale(message);
            if (!saved) {
                removalChecks.delete(binding);
                return;
            }
        } else if (!saved && !readOnly) {
            const patch = { op: 'dismiss', binding: mediaBinding(ctx, message), urls: entries.map(e => e.url) };
            saved = await saveVerified(ctx, binding, message, signal, {
                patch, valid: current, resolve: removalTarget,
                guard: latest => {
                    const target = removalTarget({ ...ctx, chat: latest.messages }, binding);
                    if (target && removedOnDisk(target.message, entries)) return 'clean';
                    return sameHeader(context(), disk) && target && matchesRemovalChat(chat, latest.messages, target.index, entries);
                },
                check: extra => removalSaved(extra, message, entries),
            });
        }
        if (!sameHeader(context(), disk)) {
            warnStale(message);
            canRecover = false;
        }
    } catch {
        // An unavailable or malformed chat read cannot authorize a write or ACK.
    }
    if (!current()) return;
    if (saved) {
        // Both acknowledgements depend on disk verification, independently.
        recover(entries);
        try {
            await Promise.all(entries.map(async item => {
                const post = dismissalPosts.get(item);
                if (!post || !api.ackDismissal) return;
                await post;
                if (current() && dismissalPosts.has(item)) await api.ackDismissal(dismissalBody(queue, item), signal);
            }));
            if (!current()) return;
            removalChecks.delete(binding);
            queue.entries = queue.entries.filter(item => !entries.includes(item));
            storeRemovals(queue);
            return canRecover;
        } catch {
            if (!current()) return;
            // A lost server ACK needs a read-back, not another chat write.
        }
    } else {
        if (Date.now() - lastRemovalWarning > 30000) {
            lastRemovalWarning = Date.now();
            toastr.warning('删除结果尚未保存到聊天。请保留此标签页，恢复保存后重新打开聊天以同步。');
        }
        for (const item of entries) backUpRemoval(queue, item);
    }
    if (settings.enabled && attempt < retryDelays.length) {
        check.timer = setTimeout(() => verifyRemovals(entries, attempt + 1, saved), retryDelays[attempt]);
    } else removalChecks.delete(binding);
}

function redrawGallery(ctx, message) {
    if (picker?.message === message && picker.dialog.open) picker.dialog.close();
    const row = rowFor(ctx.chat.indexOf(message));
    if (row) ctx.appendMediaToMessage(message, jQuery(row), SCROLL_BEHAVIOR.KEEP);
}

// Native deletion edits the displayed gallery, but its active swipe may
// still store the same attachments under plain keys. Convert it only when
// replaying an actual removal, before syncDeletedMedia updates its array.
function prepareRemoval(ctx, message) {
    const swipe = message.swipe_info?.[message.swipe_id ?? 0];
    if (hasLegacyMedia(message.extra)) ctx.ensureMessageMediaIsArray(message);
    if (hasLegacyMedia(swipe?.extra)) ctx.ensureMessageMediaIsArray(swipe);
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
            prepareRemoval(ctx, message);
            for (const removed of urls) {
                if (queue.entries.some(item => sameTarget(item, binding) && item.url === removed)) continue;
                const jobs = message.extra.storyDirector.jobIds;
                const jobIds = Array.isArray(jobs) ? jobs.filter(validJobId) : [];
                const entry = { ...binding, url: removed, jobIds };
                queue.entries.push(entry);
                backUpRemoval(queue, entry);
            }
            changed.add(message);
        } });
    }
    if (changed.size) storeRemovals(queue);
    if (!loading && !changed.size) return;
    const checks = [];
    const batches = new Map();
    for (const entry of queue.entries) {
        const target = removalTarget(ctx, entry);
        if (!target || (!loading && !changed.has(target.message))) continue;
        if (!batches.has(target.message)) batches.set(target.message, []);
        batches.get(target.message).push(entry);
    }
    for (const [message, entries] of batches) {
        if (loading) {
            prepareRemoval(ctx, message);
            const before = message.extra.media?.length;
            if (!syncDeletedMedia(message, undefined, { pending: entries })) continue;
            if (before !== message.extra.media?.length) redrawGallery(ctx, message);
        }
        if (nativeSave) {
            // The event precedes ST's own save. Let that write finish first.
            clearTimeout(removalChecks.get(entries[0])?.timer);
            const timer = setTimeout(() => verifyRemovals(entries, 0, true), 0);
            removalChecks.set(entries[0], { timer });
        } else checks.push(verifyRemovals(entries, 0, !settings.enabled && !loading));
    }
    if (settings.enabled && changed.size && !loading && !rendering) renderRows();
    return checks;
}

function scheduleRecovery() {
    clearTimeout(recoveryTimer);
    const { chatId, groupId } = context();
    recoveryTimer = setTimeout(() => {
        if (context().chatId !== chatId || context().groupId !== groupId) return;
        if (dismissalUnavailable) refreshChat(true);
        else recover();
    }, 5000);
}

async function recover(verified, checks = []) {
    const { chat, chatId, groupId } = context();
    if (!settings.enabled || !chatId || dismissalLoad || dismissalUnavailable) return;
    const { signal } = session;
    const current = () => !signal.aborted && !dismissalLoad && !dismissalUnavailable &&
        context().chat === chat && context().chatId === chatId && context().groupId === groupId;
    // A delayed response can describe jobs already acknowledged by a newer check.
    const waiting = pendingRemovals();
    try {
        const { jobs } = await api.pending(chatId, signal);
        // Fetch in parallel, but do not deliver results from an unchecked page.
        if (checks.length && !(await Promise.all(checks)).every(Boolean)) return;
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

function resetRemovalChecks() {
    for (const check of removalChecks.values()) clearTimeout(check.timer);
    removalChecks.clear();
    dismissalLoad = undefined;
    dismissalUnavailable = false;
}

function missingRoute(error) {
    return error?.status === 404 || error?.status === 405;
}

async function readDismissals(chatId, signal) {
    if (!chatId || !api.dismissals) return [];
    try {
        const result = await api.dismissals(chatId, signal);
        return Array.isArray(result?.dismissals) ? result.dismissals : null;
    } catch (error) {
        // A missing route on an older server leaves the tab queue usable.
        // A transient outage needs a fresh read before delivering pending jobs.
        return missingRoute(error) ? [] : null;
    }
}

function refreshChat(reconnect = false) {
    resetRemovalChecks();
    const { chat, chatId, groupId } = context();
    const { signal } = session;
    refreshHealth();
    const load = dismissalLoad = readDismissals(chatId, signal);
    load.then(records => {
        if (dismissalLoad !== load) return;
        dismissalLoad = undefined;
        const ctx = context();
        if (signal.aborted || ctx.chat !== chat || ctx.chatId !== chatId || ctx.groupId !== groupId) return;
        dismissalUnavailable = records === null;
        if (records) importDismissals(String(chatId), records);
        const checks = reconcileMedia(chat, { loading: true });
        if (!settings.enabled) return;
        renderRows();
        if (dismissalUnavailable) scheduleRecovery();
        else {
            if (reconnect === true) checks.push(checkComicSources(chat, signal, true));
            recover(undefined, checks);
        }
    });
}

document.getElementById('image_overswipe')?.addEventListener('input', () => { delete settings.previousOverswipe; });
document.getElementById('openai_media_inlining')?.addEventListener('input', () => queueMicrotask(controls.refresh));
eventSource.on(eventTypes.SETTINGS_UPDATED, controls.refresh);
eventSource.on(eventTypes.APP_READY, refreshChat);
eventSource.on(eventTypes.CHAT_CHANGED, () => {
    mergedStale = false;
    controls.setStale?.(false);
    refreshChat();
});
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
window.addEventListener('online', () => { syncCapabilities(); refreshChat(true); });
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
