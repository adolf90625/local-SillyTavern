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
    if (!ctx.groupId) return ctx.characters[ctx.characterId];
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
    if (!uid) message.extra.storyDirector = { messageUid: ctx.uuidv4() };
    const info = message.extra.storyDirector;
    info.sourceDate = message.send_date == null ? null : String(message.send_date);
    info.sourceSwipeId = message.swipe_id ?? 0;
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
        ? /^\/user\/files\/story-director\/[\w.-]+\.mp4$/
        : /^\/user\/images\/story-director\/[\w-]+\/(?:strip|panel-[123])\.png$/;
    return typeof url === 'string' && format.test(url);
}

// Only ST user assets are valid. Do not turn server-supplied strings into arbitrary image requests.
export function assetUrl(url, video = false) {
    if (!isAssetUrl(url, video)) throw new Error('文件地址无效，请检查漫画工坊的输出目录。');
    return url;
}

// A job ID alone can survive an incomplete save. Remember which URLs actually
// reached the gallery, including older results superseded by a reroll.
function rememberAttachment(info, url) {
    if (!Array.isArray(info.attachedUrls)) info.attachedUrls = [];
    if (!info.attachedUrls.includes(url)) info.attachedUrls.push(url);
}

export function attachmentState(extra, job) {
    const info = extra?.storyDirector;
    if (!Array.isArray(info?.jobIds) || !info.jobIds.includes(job.jobId)) return;
    const url = job.kind === 'video' ? job.result.videoUrl : job.result.stripUrl;
    if (Array.isArray(extra.media) && extra.media.some(item => item?.url === url)) return 'attached';
    // Older chats only recorded the latest comic and video URLs.
    if (info.stripUrl === url || info.videoUrl === url ||
        (Array.isArray(info.attachedUrls) && info.attachedUrls.includes(url))) return 'deleted';
}

// ST branches from swipe_info, but its gallery delete edits the live extra only.
export function syncDeletedMedia(message, deletedUrl) {
    const snapshot = message?.swipe_info?.[message.swipe_id ?? 0]?.extra;
    if (!Array.isArray(snapshot?.media) || !snapshot.media.length) return false;
    const info = branchRecord(message);
    if (!info || snapshot.storyDirector?.messageUid !== info.messageUid) return false;
    const extra = message.extra;
    if (extra.media != null && !Array.isArray(extra.media)) return false;
    const current = new Set(extra.media?.map(item => item?.url));
    const removed = snapshot.media.filter(item => !current.has(item?.url) &&
        (isAssetUrl(item?.url, false) || isAssetUrl(item?.url, true)));
    if (!removed.length || (deletedUrl && !removed.some(item => item.url === deletedUrl))) return false;
    for (const { url } of removed) {
        rememberAttachment(info, url);
        rememberAttachment(snapshot.storyDirector, url);
    }
    for (const key of ['media', 'media_index', 'inline_image']) {
        if (Object.hasOwn(extra, key)) snapshot[key] = structuredClone(extra[key]);
        else delete snapshot[key];
    }
    return true;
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
    if (state) return { ...target, added: false, deleted: state === 'deleted' };

    ctx.ensureMessageMediaIsArray(message);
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
    if (time >= (info.lastStartedAt ?? 0)) {
        extra.media_index = extra.media.findIndex(item => item.url === url);
        info.lastStartedAt = time;
    }
    if (!video && time >= (info.comicStartedAt ?? 0)) {
        const layout = result.comic?.layout ?? result.layout ?? '3panel';
        Object.assign(info, { comicId: result.comicId, stripUrl: url, layout, comicStartedAt: time });
    } else if (video && time >= (info.videoStartedAt ?? 0)) {
        Object.assign(info, { videoId: result.videoId, videoUrl: url, videoStartedAt: time });
        info.comicId ??= result.comicId;
    }
    if (!info.jobIds?.includes(jobId)) (info.jobIds ??= []).push(jobId);
    rememberAttachment(info, url);
    return { ...target, added };
}
