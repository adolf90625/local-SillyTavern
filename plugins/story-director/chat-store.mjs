import { hash, randomUUID } from 'node:crypto';
import { lstatSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { RequestError, validateChatPatch, validId } from './contract.mjs';

function match(condition) {
    if (!condition) throw new RequestError(409, 'chat_conflict');
}

function isPathUnderParent(parent, file) {
    const rel = path.relative(parent, file);
    return rel && !path.isAbsolute(rel) && rel !== '..' && !rel.startsWith('..' + path.sep);
}

function chatFile(dirs, { groupId, characterAvatar, chatId }) {
    if (!dirs?.chats || !dirs.groupChats) throw new RequestError(401, 'unauthorized');
    const base = groupId == null ? dirs.chats : dirs.groupChats;
    const parent = groupId == null ? path.join(base, characterAvatar.slice(0, -4)) : base;
    const file = path.resolve(parent, chatId + '.jsonl');
    const root = path.resolve(dirs.root);
    if (!isPathUnderParent(root, base) || !isPathUnderParent(base, file) ||
        !isPathUnderParent(parent, file)) throw new RequestError();
    // Check intermediate directories as well as the final file for links and junctions.
    let current = root;
    for (const part of ['', ...path.relative(root, file).split(path.sep)]) {
        current = path.join(current, part);
        const stat = lstatSync(current);
        if (stat.isSymbolicLink()) throw new RequestError();
        if (current === file ? !stat.isFile() || stat.nlink !== 1 : !stat.isDirectory()) {
            throw new RequestError(409, 'chat_unreadable');
        }
    }
    return file;
}

const object = value => value && typeof value === 'object' && !Array.isArray(value);
const hasMedia = (extra, url) => extra.media?.some(item => item?.url === url);
const uid = extra => extra?.storyDirector?.messageUid;

function validHeader(row, groupId) {
    if (Object.hasOwn(row, 'mes')) return false;
    if (Object.hasOwn(row, 'chat_metadata')) return row.chat_metadata === null || object(row.chat_metadata);
    return groupId == null && (Object.hasOwn(row, 'user_name') || Object.hasOwn(row, 'character_name'));
}

function locate(messages, { binding, op }) {
    const { messageUid, characterAvatar, swipeId, groupId } = binding;
    const matches = messages.filter(m => uid(m.extra) === messageUid);
    const message = op === 'bind' ? messages[binding.messageIndex] : matches[0];
    match(message && matches.length <= 1 && (!matches.length || matches[0] === message));
    match(message.original_avatar == null ? groupId == null : message.original_avatar === characterAvatar);
    const active = message.swipe_id ?? 0;
    match(Number.isSafeInteger(active) && active >= 0);
    if (message.swipes != null) match(Array.isArray(message.swipes) && active < message.swipes.length);
    // A rendered legacy snapshot can exist only in the browser. Never allocate
    // an indexed slot here, as that could serialize missing siblings as null.
    const snapshot = message.swipe_info?.[active];
    if (message.swipe_info != null) {
        match(Array.isArray(message.swipe_info));
        if (!object(snapshot)) {
            match(!message.is_user && !message.extra?.isSmallSys && (active === 0 || Array.isArray(message.swipes)));
        }
    }
    const swipe = object(snapshot) ? snapshot : undefined;
    const proven = uid(swipe?.extra) === messageUid && message.swipes?.[active] === message.mes;
    match(active === swipeId || (op === 'attach' && active < swipeId && proven));
    const source = message.extra?.storyDirector?.sourceSwipeId;
    match(source == null || source === active || (active < source && proven));
    for (const row of messages) {
        if (!Array.isArray(row.swipe_info)) continue;
        match(!row.swipe_info.some((s, i) => (row !== message || i !== active) && uid(s?.extra) === messageUid));
    }
    const copies = (swipe ? [message, swipe] : [message]).map(row => {
        const extra = row.extra ??= {};
        match(object(extra) && (extra.media == null || Array.isArray(extra.media)));
        const info = extra.storyDirector;
        match(info == null || (object(info) && (info.messageUid == null || info.messageUid === messageUid)));
        for (const key of ['jobIds', 'attachedUrls', 'dismissedUrls', 'comics']) {
            match(info?.[key] == null || Array.isArray(info[key]));
        }
        return extra;
    });
    return { message, copies, active };
}

function bind({ message, copies, active }, { binding, expected }) {
    const sourceDate = message.send_date == null ? null : String(message.send_date);
    match(message.mes === expected.mes && sourceDate === expected.send_date);
    const fields = { messageUid: binding.messageUid, sourceSwipeId: active, sourceDate };
    if (copies.every(extra => Object.entries(fields).every(([k, v]) => extra.storyDirector?.[k] === v))) {
        return 'already_bound';
    }
    for (const extra of copies) Object.assign(extra.storyDirector ??= {}, fields);
    return 'bound';
}

function remember(info, key, value) {
    const list = info[key] ??= [];
    if (!list.includes(value)) list.push(value);
}

// Match ST's ensureMessageMediaIsArray for plain JSON. Only the target and
// its active swipe are eligible, and a no-op patch never serializes them.
export function migrateMediaToArray(extra) {
    if (Object.hasOwn(extra, 'file')) {
        if (!Array.isArray(extra.files)) extra.files = [];
        if (extra.file) extra.files.push(extra.file);
        delete extra.file;
    }
    const swipes = Array.isArray(extra.image_swipes);
    const image = Object.hasOwn(extra, 'image');
    const video = Object.hasOwn(extra, 'video');
    if (!swipes && !image && !video) return;
    const media = extra.media ??= [];
    const valid = url => typeof url === 'string' && url.length > 0;
    if (swipes) {
        for (const url of extra.image_swipes) {
            if (!valid(url)) continue;
            extra.media_display = 'gallery';
            media.push({ type: 'image', url });
        }
        delete extra.image_swipes;
    }
    if (image) {
        if (valid(extra.image)) media.push({ type: 'image', url: extra.image });
        if (extra.media_display === 'gallery') {
            const index = media.findIndex(item => item.url === extra.image);
            if (index >= 0) extra.media_index = index;
        }
        delete extra.image;
        // Only a plain image triggers URL deduplication, before adding video.
        const seen = new Set();
        extra.media = media.filter(item => !seen.has(item.url) && seen.add(item.url));
    }
    if (video) {
        if (valid(extra.video)) extra.media.push({ type: 'video', url: extra.video });
        delete extra.video;
    }
}

function addArtwork(extra, { result, startedAt, jobId, kind }, url) {
    const info = extra.storyDirector;
    const video = kind === 'video';
    const media = extra.media ??= [];
    if (!media.length) {
        extra.media_display ??= 'gallery';
        extra.inline_image = true;
    }
    if (!hasMedia(extra, url)) media.push({ type: video ? 'video' : 'image', url, source: 'generated', append_title: false });
    if (!info.jobIds?.includes(jobId) && startedAt >= (info.lastStartedAt ?? 0)) {
        extra.media_index = media.findIndex(item => item?.url === url);
        info.lastStartedAt = startedAt;
    }
    if (video) {
        if (startedAt >= (info.videoStartedAt ?? 0)) {
            Object.assign(info, { videoId: result.videoId, videoUrl: url, videoStartedAt: startedAt });
        }
    } else {
        const comics = info.comics ??= [];
        if (info.comicId && info.stripUrl && !comics.some(c => c?.stripUrl === info.stripUrl)) {
            comics.push({ comicId: info.comicId, stripUrl: info.stripUrl, layout: info.layout ??
                (info.stripUrl.endsWith('/panel-1.png') ? 'single' : '3panel'), startedAt: info.comicStartedAt ?? 0 });
        }
        const layout = url.endsWith('/panel-1.png') ? 'single' : '3panel';
        const comic = { comicId: result.comicId, stripUrl: url, layout, startedAt };
        const old = comics.find(c => c?.stripUrl === url);
        if (!old) comics.push(comic);
        else if (startedAt >= (old.startedAt ?? 0)) Object.assign(old, comic);
        if (startedAt >= (info.comicStartedAt ?? 0)) {
            delete info.pickedUrl;
            Object.assign(info, { comicId: result.comicId, stripUrl: url, layout, comicStartedAt: startedAt });
        }
    }
    remember(info, 'jobIds', jobId);
    remember(info, 'attachedUrls', url);
}

function attach({ copies, active }, { binding, jobId }, store) {
    const job = store.job(jobId);
    const sameOwner = other => ['chatId', 'characterAvatar', 'messageUid'].every(key => other[key] === binding[key]);
    match(job?.jobId === jobId && job.state === 'completed' && job.binding && sameOwner(job.binding) &&
        job.binding.swipeId === binding.swipeId && (job.binding.groupId == null || job.binding.groupId === binding.groupId));
    const { result, kind } = job;
    const video = kind === 'video';
    match(validId(result?.comicId, 'c') && (video || kind === 'comic'));
    const url = video ? result.videoUrl : result.stripUrl;
    const base = '/user/images/story-director/' + result.comicId + '/';
    match(video ? validId(result.videoId, 'v') && url === '/user/files/story-director/' + result.videoId + '.mp4'
        : url === base + 'strip.png' || url === base + 'panel-1.png');
    const extra = copies[0];
    const info = extra.storyDirector;
    if (copies.some(e => e.storyDirector?.dismissedUrls?.includes(url)) ||
        (!hasMedia(extra, url) && (info.attachedUrls?.includes(url) || info.stripUrl === url || info.videoUrl === url)) ||
        store.dismissals().some(d => d.url === url && (d.binding.groupId ?? null) === (binding.groupId ?? null) &&
            [active, binding.swipeId].includes(d.binding.swipeId) && sameOwner(d.binding))) return 'dismissed';
    if (copies.every(e => hasMedia(e, url) && e.storyDirector?.attachedUrls?.includes(url) &&
        e.storyDirector.jobIds?.includes(jobId))) return 'already_attached';
    addArtwork(extra, job, url);
    if (copies[1]) {
        const snapshot = copies[1];
        // The active snapshot can carry its own unrelated media and plugin fields.
        // Mirror the new artwork without removing those or changing swipe text.
        const retained = snapshot.media?.filter(item => !hasMedia(extra, item?.url)) ?? [];
        const synced = structuredClone(extra);
        for (const key of Object.keys(synced)) {
            if (!Object.hasOwn(snapshot, key) && key !== '__proto__') snapshot[key] = synced[key];
        }
        for (const key of ['media', 'media_display', 'media_index', 'inline_image', 'storyDirector']) {
            if (Object.hasOwn(synced, key)) snapshot[key] = synced[key];
        }
        snapshot.media.push(...retained);
    }
    return 'attached';
}

function removeMedia(extra, urls) {
    const info = extra.storyDirector;
    for (const url of urls) {
        const index = extra.media?.findIndex(item => item?.url === url);
        if (index >= 0) {
            extra.media = extra.media.filter(item => item?.url !== url);
            if (extra.media_index >= index) extra.media_index = Math.max(0, extra.media_index - 1);
            if (!extra.media.length) delete extra.inline_image;
        }
        remember(info, 'attachedUrls', url);
        remember(info, 'dismissedUrls', url);
    }
    if (urls.includes(info.videoUrl)) {
        for (const key of ['videoUrl', 'videoId', 'videoStartedAt']) delete info[key];
    }
    const remaining = new Map();
    for (const item of extra.media ?? []) {
        const stripUrl = item?.url;
        const image = /^\/user\/images\/story-director\/(sdc-[\w-]{1,80})\/(strip|panel-1)\.png$/.exec(stripUrl);
        if (!image || info.dismissedUrls.includes(stripUrl)) continue;
        const comic = { comicId: image[1], stripUrl, layout: image[2] === 'strip' ? '3panel' : 'single' };
        const saved = info.comics?.find(c => c?.stripUrl === stripUrl && c.comicId === comic.comicId);
        if (saved?.startedAt > 0) comic.startedAt = saved.startedAt;
        remaining.set(stripUrl, comic);
    }
    const comics = [...remaining.values()];
    info.comics = info.comics?.filter(c => !urls.includes(c?.stripUrl)) ?? comics;
    if (urls.includes(info.pickedUrl)) delete info.pickedUrl;
    if (info.comicId && !urls.includes(info.stripUrl)) return;
    const [latest, next] = [...comics].sort((a, b) => b.startedAt - a.startedAt);
    const choice = remaining.get(info.pickedUrl) ?? (comics.length === 1 || (comics.length > 1 &&
        comics.every(c => c.startedAt) && latest.startedAt > next.startedAt) ? latest : undefined);
    for (const key of ['comicId', 'stripUrl', 'layout', 'comicStartedAt']) delete info[key];
    if (choice) {
        const { startedAt, ...selection } = choice;
        Object.assign(info, selection);
        if (startedAt) info.comicStartedAt = startedAt;
    }
}

function dismiss({ copies }, { urls }) {
    if (!copies.some(extra => urls.some(url => hasMedia(extra, url)))) return 'already_dismissed';
    for (const extra of copies) {
        extra.storyDirector ??= structuredClone(copies[0].storyDirector);
        removeMedia(extra, urls);
    }
    return 'dismissed';
}

// Preserve even mixed line endings, whitespace, the original BOM and empty lines.
function transform(bytes, request, store) {
    const lines = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes).split(/(\r\n|\n|\r)/);
    const messages = [];
    const offsets = new Map();
    for (let i = 0; i < lines.length; i += 2) {
        const raw = i === 0 ? lines[i].replace(/^\uFEFF/, '') : lines[i];
        if (i && !raw.trim()) continue;
        const row = JSON.parse(raw);
        if (!object(row) || (!i && !validHeader(row, request.binding.groupId))) {
            throw new RequestError(409, 'chat_unreadable');
        }
        if (i) {
            messages.push(row);
            offsets.set(row, i);
        }
    }
    const target = locate(messages, request);
    if (request.op === 'attach' || request.op === 'dismiss') {
        for (const extra of target.copies) migrateMediaToArray(extra);
    }
    const status = { bind, attach, dismiss }[request.op](target, request, store);
    const changed = status === 'bound' || status === 'attached' || (request.op === 'dismiss' && status === 'dismissed');
    if (changed) lines[offsets.get(target.message)] = JSON.stringify(target.message);
    const output = changed ? Buffer.from(lines.join('')) : bytes;
    return { output, result: { ok: true, status, revision: hash('sha256', output) } };
}

export function patchJsonl(bytes, body, store) {
    try { return transform(bytes, validateChatPatch(body), store); }
    catch (error) {
        if (error instanceof RequestError) throw error;
        throw new RequestError(409, 'chat_unreadable');
    }
}

export function patchChat(dirs, store, body) {
    const request = validateChatPatch(body);
    // No yield between reading the latest bytes and replacing this one file.
    let file, bytes, patch;
    try {
        file = chatFile(dirs, request.binding);
        bytes = readFileSync(file);
        patch = transform(bytes, request, store);
    } catch (error) {
        if (error instanceof RequestError) throw error;
        if (!bytes && error.code === 'ENOENT') throw new RequestError(404, 'chat_not_found');
        throw new RequestError(409, 'chat_unreadable');
    }
    if (patch.output !== bytes) {
        const tmp = path.join(path.dirname(file), randomUUID() + '.tmp');
        try {
            writeFileSync(tmp, patch.output, { flag: 'wx', mode: 0o600 });
            renameSync(tmp, file);
        } finally {
            rmSync(tmp, { force: true });
        }
    }
    return patch.result;
}
