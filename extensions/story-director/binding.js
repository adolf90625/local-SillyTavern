// Values used by the SillyTavern gallery wire format.
const MEDIA_DISPLAY = { GALLERY: 'gallery' };
const MEDIA_SOURCE = { GENERATED: 'generated' };
const MEDIA_TYPE = { IMAGE: 'image', VIDEO: 'video' };
import { fallbackCapabilities } from './config.js';

export const defaults = {
    enabled: true, layout: '3panel', style: 'anime', plannerModel: 'qwen3-4b',
};

export function summary(settings, config = fallbackCapabilities) {
    if (!settings.enabled) return '🎨 漫画工坊：已关闭';
    const selected = config.styles.find(s => s.id === settings.style);
    const standard = fallbackCapabilities.styles.find(s => s.id === settings.style);
    const short = {
        anime: '日漫',
        stylized_fast: '2.5D 极速',
        stylized_hq: '2.5D 精出',
    }[settings.style];
    const name = selected?.label === standard?.label ? short : selected?.label;
    const form = settings.layout === 'single' ? '单图' : '3格';
    return '🎨 漫画工坊：' + form + ' · ' + (name ?? settings.style) + ' · 跟随角色';
}

function character(ctx, message) {
    if (ctx.groupId == null) return ctx.characters[ctx.characterId];
    const members = ctx.groups.find(g => g.id == ctx.groupId)?.members ?? [];
    const avatar = message.original_avatar || members[0];
    return ctx.characters.find(c => c.avatar === avatar);
}

function matchesSwipe(message, uid) {
    const index = message.swipe_id ?? 0;
    return message.swipe_info?.[index]?.extra?.storyDirector?.messageUid === uid &&
        message.swipes?.[index] === message.mes;
}

/**
 * A new ST swipe can inherit extra before its own swipe_info is populated.
 * @param {ChatMessage} message
 * @returns {object|undefined}
 */
export function branchRecord(message) {
    const info = message?.extra?.storyDirector;
    if (!info?.messageUid) return;
    const index = message.swipe_id ?? 0;
    const other = message.swipe_info?.findIndex((swipe, i) =>
        i !== index && swipe?.extra?.storyDirector?.messageUid === info.messageUid);
    if (other >= 0 && (info.sourceSwipeId ?? Math.min(index, other)) !== index) return;
    if (info.sourceSwipeId != null && info.sourceSwipeId !== index &&
        (index > info.sourceSwipeId || !matchesSwipe(message, info.messageUid))) return;
    return info;
}

function uidOf(ctx, message) {
    const info = branchRecord(message);
    // Continue also changes send_date. Only a duplicate can be a copied message.
    if (info?.sourceDate != null && String(message.send_date) !== info.sourceDate &&
        ctx.chat.some(m => m !== message && m.extra?.storyDirector?.messageUid === info.messageUid)) return;
    return info?.messageUid;
}
const chatIdOf = ctx => String(ctx.chatId ?? '');

export function createBinding(ctx, messageIndex) {
    const message = ctx.chat[messageIndex];
    if (!chatIdOf(ctx) || !message || !Number.isInteger(messageIndex)) {
        throw new Error('请先打开聊天，再选择要绘制的楼层。');
    }
    const card = character(ctx, message);
    message.extra ??= {};
    const uid = uidOf(ctx, message);
    if (uid && ctx.chat.some(m => m !== message && uidOf(ctx, m) === uid)) {
        throw new Error('有两楼的标识完全相同，为避免贴错作品，已暂停生成。');
    }
    if (!uid) message.extra.storyDirector = {
        messageUid: ctx.uuidv4(),
        sourceDate: message.send_date == null ? null : String(message.send_date),
        sourceSwipeId: message.swipe_id ?? 0,
    };
    const info = message.extra.storyDirector;
    return {
        chatId: chatIdOf(ctx),
        characterAvatar: card?.avatar ?? message.original_avatar ?? '',
        characterName: card?.name ?? ctx.name2 ?? '',
        messageUid: info.messageUid,
        messageIndex,
        swipeId: message.swipe_id ?? 0,
    };
}

export function sameTarget(a, b) {
    return Boolean(a && b && a.chatId && a.messageUid && a.chatId === b.chatId
        && a.messageUid === b.messageUid && a.swipeId === b.swipeId
        && a.characterAvatar === b.characterAvatar);
}

// Deletion must never allocate a UID or rebind an inherited swipe.
export function mediaBinding(ctx, message) {
    return {
        chatId: chatIdOf(ctx),
        characterAvatar: character(ctx, message)?.avatar ?? message.original_avatar ?? '',
        messageUid: branchRecord(message)?.messageUid,
        swipeId: message.swipe_id ?? 0,
    };
}

// Indexes move when a message above the target is deleted. Never fall back to an index.
export function locate(ctx, binding) {
    if (typeof binding?.messageUid !== 'string' || !binding.messageUid || !binding.chatId || chatIdOf(ctx) !== binding.chatId) return null;
    const matches = m => m.extra?.storyDirector?.messageUid === binding.messageUid && uidOf(ctx, m) === binding.messageUid;
    const index = ctx.chat.findIndex(matches);
    if (index < 0 || ctx.chat.findLastIndex(matches) !== index) return null;
    const message = ctx.chat[index];
    const avatar = character(ctx, message)?.avatar ?? message.original_avatar ?? '';
    const swipe = message.swipe_id ?? 0;
    if (avatar !== binding.characterAvatar || (swipe !== binding.swipeId &&
        !(swipe < binding.swipeId && matchesSwipe(message, binding.messageUid)))) return null;
    return { message, index };
}

function storyInput(ctx, binding, message, index) {
    const card = character(ctx, message);
    const data = card?.data ?? card ?? {};
    return {
        storyText: message.mes ?? '',
        recentContext: ctx.chat.slice(Math.max(0, index - 2), index).reverse().map(m => m.mes ?? ''),
        characterCard: {
            name: card?.name ?? binding.characterName,
            description: data.description ?? '', personality: data.personality ?? '', scenario: data.scenario ?? '',
        },
    };
}

export function comicRequest(ctx, binding, settings, rerollPanel = null, config) {
    const { message, index } = locate(ctx, binding);
    return {
        binding: { ...binding, messageIndex: index },
        ...(rerollPanel == null && storyInput(ctx, binding, message, index)),
        options: {
            // Omit the default for older plugin versions that reject unknown fields.
            ...(settings.layout === 'single' && { layout: 'single' }),
            style: settings.style,
            plannerModel: settings.plannerModel,
            rerollComicId: rerollPanel != null ? message.extra.storyDirector.comicId : null,
            rerollPanel, promptOverrides: null,
        },
    };
}

function isAssetUrl(url, video) {
    const format = video
        ? /^\/user\/files\/story-director\/sdv-[\w-]{1,80}\.mp4$/
        : /^\/user\/images\/story-director\/sdc-[\w-]{1,80}\/(?:strip|panel-[123])\.png$/;
    return typeof url === 'string' && format.test(url);
}

// Only ST user assets are valid. Do not turn server-supplied strings into arbitrary image requests.
export function assetUrl(url, video = false) {
    if (!isAssetUrl(url, video)) throw new Error('文件地址无效，请检查漫画工坊的输出目录。');
    return url;
}

// A job ID alone can survive an incomplete save. Remember which URLs actually
// reached the gallery, including older results superseded by a reroll.
function remember(info, key, value) {
    if (!Array.isArray(info[key])) info[key] = [];
    if (!info[key].includes(value)) info[key].push(value);
}

export function attachmentState(extra, job) {
    const info = extra?.storyDirector;
    const url = job.kind === 'video' ? job.result.videoUrl : job.result.stripUrl;
    if (info?.dismissedUrls?.includes(url)) return 'deleted';
    if (!Array.isArray(info?.jobIds) || !info.jobIds.includes(job.jobId)) return;
    if (Array.isArray(extra.media) && extra.media.some(item => item?.url === url)) return 'attached';
    // Older chats only recorded the latest comic and video URLs.
    if (info.stripUrl === url || info.videoUrl === url ||
        (Array.isArray(info.attachedUrls) && info.attachedUrls.includes(url))) return 'deleted';
}

export function isGeneratedUrl(url) {
    return isAssetUrl(url, false) || isAssetUrl(url, true);
}

function comicsOf(info) {
    const comics = Array.isArray(info.comics) ? info.comics : [];
    // Preserve the active comic when adding the first result to an older gallery.
    if (info.comicId && isAssetUrl(info.stripUrl, false) && !comics.some(c => c.stripUrl === info.stripUrl)) {
        comics.push({ comicId: info.comicId, stripUrl: info.stripUrl,
            layout: info.layout ?? (info.stripUrl.endsWith('/panel-1.png') ? 'single' : '3panel'),
            startedAt: info.comicStartedAt ?? 0 });
    }
    return comics;
}

// The gallery is authoritative even on old messages with no attachment history.
// Only a strip or the main image of a single-image comic can open the studio.
export function galleryComics(message) {
    const info = branchRecord(message);
    return info ? comicsInGallery(message.extra, info) : [];
}

function comicsInGallery(extra, info) {
    if (!Array.isArray(extra.media)) return [];
    const history = new Map((Array.isArray(info.comics) ? info.comics : []).map(c => [c?.stripUrl, c]));
    const seen = new Set(Array.isArray(info.dismissedUrls) ? info.dismissedUrls : []);
    const comics = [];
    for (const item of extra.media) {
        const stripUrl = item?.url;
        if (seen.has(stripUrl) || !isAssetUrl(stripUrl, false) || !/\/(?:strip|panel-1)\.png$/.test(stripUrl)) continue;
        seen.add(stripUrl);
        const comicId = stripUrl.split('/').at(-2);
        const comic = { comicId, stripUrl, layout: stripUrl.endsWith('/strip.png') ? '3panel' : 'single' };
        const saved = history.get(stripUrl);
        if (saved?.comicId === comicId && Number.isFinite(saved.startedAt) && saved.startedAt > 0) comic.startedAt = saved.startedAt;
        comics.push(comic);
    }
    return comics;
}

function preferredComic(info, comics) {
    if (comics.length <= 1) return comics[0];
    const picked = comics.find(c => c.stripUrl === info.pickedUrl);
    if (picked) return picked;
    const dated = comics.filter(c => c.startedAt);
    const latest = dated.sort((a, b) => b.startedAt - a.startedAt)[0];
    if (!latest || latest.startedAt === dated[1]?.startedAt) return;
    // A new generation can have been added to a gallery with undated images.
    // Never promote a partial time record to replace a deleted selection.
    if (dated.length === comics.length || latest.stripUrl === info.stripUrl) return latest;
}

function setComic(info, comic) {
    const startedAt = comic?.startedAt ?? (comic?.stripUrl === info.stripUrl ? info.comicStartedAt : undefined);
    for (const key of ['comicId', 'stripUrl', 'layout', 'comicStartedAt']) delete info[key];
    if (info.pickedUrl !== comic?.stripUrl) delete info.pickedUrl;
    if (!comic) return;
    Object.assign(info, { comicId: comic.comicId, stripUrl: comic.stripUrl, layout: comic.layout });
    if (startedAt) info.comicStartedAt = startedAt;
}

export function pickComic(message, url) {
    const choice = galleryComics(message).find(c => c.stripUrl === url);
    if (!choice) return false;
    const info = branchRecord(message);
    info.pickedUrl = url;
    setComic(info, choice);
    return true;
}

// Replay only the named removals. In particular, the active swipe may have
// attachments or metadata of its own which must not be copied over from extra.
function dismissFromGallery(extra, pending) {
    const info = extra.storyDirector;
    const urls = new Set();
    for (const { url, jobIds = [] } of pending) {
        if (!isGeneratedUrl(url)) continue;
        urls.add(url);
        const index = extra.media?.findIndex(item => item?.url === url);
        if (index >= 0) {
            extra.media = extra.media.filter(item => item?.url !== url);
            if (extra.media_index >= index) extra.media_index = Math.max(0, extra.media_index - 1);
            if (!extra.media.length) delete extra.inline_image;
        }
        for (const id of jobIds) remember(info, 'jobIds', id);
        remember(info, 'attachedUrls', url);
        remember(info, 'dismissedUrls', url);
    }
    const comics = comicsInGallery(extra, info);
    info.comics = Array.isArray(info.comics) ? info.comics.filter(c => !urls.has(c?.stripUrl)) : comics;
    if (urls.has(info.pickedUrl)) delete info.pickedUrl;
    if (!info.comicId || urls.has(info.stripUrl)) setComic(info, preferredComic(info, comics));
    if (urls.has(info.videoUrl)) {
        for (const key of ['videoId', 'videoUrl', 'videoStartedAt']) delete info[key];
    }
}

// Compare the JSON fields ST actually saves, independent of object key order.
// Undefined properties (e.g. optional swipe timestamps) are omitted on the wire.
export function sameJson(a, b) {
    if (a === b) return true;
    if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length &&
            a.every((value, index) => sameJson(value, b[index]));
    }
    const keys = obj => Object.keys(obj).filter(key => obj[key] !== undefined);
    const fields = keys(a);
    return fields.length === keys(b).length && fields.every(key => Object.hasOwn(b, key) && sameJson(a[key], b[key]));
}

// The host saves the whole chat. Allow only the result of deleting the pending
// URLs from a copy of the saved target, including its own active swipe.
export function matchesRemovalChat(chat, disk, index, entries) {
    if (chat.length !== disk.length) return false;
    const expected = structuredClone(disk[index]);
    if (!syncDeletedMedia(expected, undefined, { pending: entries })) return false;
    const swipe = message => message.swipe_info?.[message.swipe_id ?? 0]?.extra;
    const local = chat[index];
    for (const [before, after, current] of [
        [disk[index].extra, expected.extra, local.extra],
        [swipe(disk[index]), swipe(expected), swipe(local)],
    ]) {
        if (!before?.media?.length || !current || !after) continue;
        if (current.media_index === before.media_index) after.media_index = before.media_index;
        if (after.media?.length !== 0) continue;
        // Native removal can leave an empty array or drop the gallery entirely.
        if (!Object.hasOwn(current, 'media')) delete after.media;
        if (current.inline_image !== undefined && current.inline_image === before.inline_image) {
            after.inline_image = current.inline_image;
        }
    }
    return disk.every((message, i) => sameJson(i === index ? expected : message, chat[i]));
}

// ST branches from swipe_info, but its gallery delete edits the live extra only.
// A queued removal can also outlive the entire in-memory gallery.
export function syncDeletedMedia(message, deletedUrl, { pending = [], onRemoved } = {}) {
    const info = branchRecord(message);
    if (!info) return false;
    const swipe = message.swipe_info?.[message.swipe_id ?? 0];
    const snapshot = swipe?.extra;
    if (snapshot?.storyDirector && snapshot.storyDirector.messageUid !== info.messageUid) return false;
    const extra = message.extra;
    if (extra.media != null && !Array.isArray(extra.media)) return false;
    if (pending.length) {
        if (snapshot?.media != null && !Array.isArray(snapshot.media)) return false;
        dismissFromGallery(extra, pending);
        if (swipe) {
            swipe.extra ??= {};
            swipe.extra.storyDirector ??= structuredClone(info);
            dismissFromGallery(swipe.extra, pending);
        }
        return true;
    }
    const removed = new Set();
    const current = new Set(extra.media?.map(item => item?.url));
    const missing = url => isGeneratedUrl(url) && !current.has(url);
    for (const url of Array.isArray(info.attachedUrls) ? info.attachedUrls : []) {
        if (missing(url) && !info.dismissedUrls?.includes(url)) removed.add(url);
    }
    for (const url of [info.stripUrl, info.videoUrl]) if (missing(url)) removed.add(url);
    for (const comic of Array.isArray(info.comics) ? info.comics : []) {
        if (missing(comic?.stripUrl)) removed.add(comic.stripUrl);
    }
    if (snapshot?.storyDirector && Array.isArray(snapshot.media)) {
        for (const item of snapshot.media) if (missing(item?.url)) removed.add(item.url);
    }
    if (deletedUrl && !removed.has(deletedUrl)) return false;
    const comics = galleryComics(message);
    const selected = preferredComic(info, comics);
    // An already ambiguous gallery may predate both attachment history and
    // swipe snapshots. Remember its URLs so the next deletion has an owner.
    const missingHistory = comics.length > 1 && comics.length !== info.comics?.length;
    if (!removed.size && !missingHistory && info.comicId === selected?.comicId && info.stripUrl === selected?.stripUrl &&
        (comics.length !== 1 || info.layout === selected.layout)) return false;
    for (const url of removed) {
        remember(info, 'attachedUrls', url);
        remember(info, 'dismissedUrls', url);
    }
    if (removed.size) onRemoved?.(removed);
    info.comics = comics;
    setComic(info, selected);
    if (info.videoUrl && !current.has(info.videoUrl)) {
        for (const key of ['videoId', 'videoUrl', 'videoStartedAt']) delete info[key];
    }
    if (!swipe) return true;
    swipe.extra ??= {};
    swipe.extra.storyDirector = structuredClone(info);
    for (const key of ['media', 'media_index', 'inline_image']) {
        if (Object.hasOwn(extra, key)) swipe.extra[key] = structuredClone(extra[key]);
        else delete swipe.extra[key];
    }
    return true;
}

export function syncArtwork(message, before, sync) {
    sync();
    const active = message.swipe_id ?? 0;
    const previous = before.swipe_info?.[active];
    const swipe = message.swipe_info?.[active];
    if (previous && swipe?.extra) {
        // Native synchronization also copies text and other plugin data.
        // Keep the gallery update, preserving the original swipe around it.
        const extra = swipe.extra;
        const artwork = ['media', 'media_index', 'media_display', 'inline_image', 'storyDirector'];
        for (const [key, value] of Object.entries(previous.extra ?? {})) {
            if (!artwork.includes(key) && key !== '__proto__') extra[key] = value;
        }
        for (const item of previous.extra?.media ?? []) {
            if (extra.media && !extra.media.some(m => m?.url === item?.url)) extra.media.push(item);
        }
        message.swipe_info[active] = { ...previous, extra };
        if (!sameJson(message.swipes, before.swipes)) message.swipes = structuredClone(before.swipes);
    }
}

export function attachResult(ctx, job) {
    const target = locate(ctx, job.binding);
    if (!target || job.state !== 'completed' || !job.jobId || !job.result?.comicId) return null;
    const { kind, result, jobId } = job;
    const video = kind === 'video';
    if (!video && kind !== 'comic') return null;
    const url = assetUrl(video ? result.videoUrl : result.stripUrl, video);
    const { message } = target;
    const extra = message.extra;
    const info = extra.storyDirector;
    const state = attachmentState(extra, job);
    if (state === 'deleted') return { ...target, added: false, deleted: true };

    if (!state) ctx.ensureMessageMediaIsArray(message);
    extra.media ??= [];
    if (!extra.media.length) {
        extra.media_display ??= MEDIA_DISPLAY.GALLERY;
        extra.inline_image = true;
    }
    const added = !extra.media.some(item => item.url === url);
    if (added) {
        extra.media.push({
            type: video ? MEDIA_TYPE.VIDEO : MEDIA_TYPE.IMAGE, url,
            source: MEDIA_SOURCE.GENERATED, append_title: false,
        });
    }
    // Late recovery of an older job must not switch the active comic back.
    const time = job.startedAt ?? job.updatedAt ?? 0;
    if (!state && time >= (info.lastStartedAt ?? 0)) {
        extra.media_index = extra.media.findIndex(item => item.url === url);
        info.lastStartedAt = time;
    }
    if (!video) {
        const layout = result.comic?.layout ?? result.layout ?? (url.endsWith('/panel-1.png') ? 'single' : '3panel');
        info.comics = comicsOf(info);
        const existing = info.comics.find(c => c.stripUrl === url);
        const comic = { comicId: result.comicId, stripUrl: url, layout, startedAt: time };
        if (!existing) info.comics.push(comic);
        else if (time >= (existing.startedAt ?? 0)) Object.assign(existing, comic);
        if (time >= (info.comicStartedAt ?? 0)) {
            delete info.pickedUrl;
            Object.assign(info, { comicId: result.comicId, stripUrl: url, layout, comicStartedAt: time });
        }
    } else if (time >= (info.videoStartedAt ?? 0)) {
        Object.assign(info, { videoId: result.videoId, videoUrl: url, videoStartedAt: time });
    }
    remember(info, 'jobIds', jobId);
    remember(info, 'attachedUrls', url);
    return { ...target, added };
}
