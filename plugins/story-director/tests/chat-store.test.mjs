import test from 'node:test';
import assert from 'node:assert/strict';
import { hash } from 'node:crypto';
import { linkSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { patchChat } from '../chat-store.mjs';
import { validateChatPatch } from '../contract.mjs';
import { exit, init } from '../index.mjs';
import { MediaStore } from '../media-store.mjs';

const url = '/user/images/story-director/sdc-test/strip.png';
const movie = '/user/files/story-director/sdv-test.mp4';
const audio = { type: 'audio', url: '/sound.ogg' };
const header = '\uFEFF{ "chat_metadata" : { "variables": { "value": 7 } } }\r\n';
const suffix = '\n \r\n{ "mes" : "Other", "extra":{} }\r\n';
const identity = { chatId: 'sample', characterAvatar: 'bot.png', messageUid: 'uid', swipeId: 1 };
const binding = { ...identity, messageIndex: 0 };
const bind = { op: 'bind', binding, expected: { mes: 'Garden', send_date: '12' } };
const attach = { op: 'attach', binding, jobId: 'sdj-test' };
const dismiss = { op: 'dismiss', binding: identity, urls: [url] };
const job = { jobId: attach.jobId, kind: 'comic', startedAt: 2, state: 'completed', binding,
    result: { comicId: 'sdc-test', stripUrl: url } };
const original = { mes: 'Garden', original_avatar: 'bot.png', send_date: 12, extra: { other: true, media: [audio] },
    swipe_id: 1, swipes: ['Path', 'Garden'], swipe_info: [{ extra: { sibling: true } }, { send_date: 12, extra: { note: 1 } }] };

function setup(t, group = false) {
    const root = mkdtempSync(path.join(import.meta.dirname, 'patch-'));
    t.after(() => rmSync(root, { recursive: true, force: true }));
    const dirs = { root, userImages: path.join(root, 'images'), files: path.join(root, 'files'),
        chats: path.join(root, 'individual'), groupChats: path.join(root, 'shared') };
    const store = new MediaStore(dirs);
    store.saveJob(job);
    const folder = group ? dirs.groupChats : path.join(dirs.chats, 'bot');
    mkdirSync(folder, { recursive: true });
    const file = path.join(folder, 'sample.jsonl');
    const write = (message, head = header, tail = suffix) => writeFileSync(file, head + JSON.stringify(message) + tail);
    write(original);
    const raw = () => readFileSync(file, 'utf8');
    const read = () => JSON.parse(raw().split('\n')[1]);
    const patch = body => {
        const request = group ? { ...body, binding: { ...body.binding, groupId: 'team' } } : body;
        const result = patchChat(dirs, store, request);
        assert.equal(result.revision, hash('sha256', readFileSync(file)));
        assert.equal(result.ok, true);
        return result.status;
    };
    const unchanged = (body, status) => {
        const before = raw();
        const inode = statSync(file, { bigint: true }).ino;
        if (typeof status === 'number') assert.throws(() => patch(body), { status });
        else assert.equal(patch(body), status);
        assert.equal(raw(), before);
        assert.equal(statSync(file, { bigint: true }).ino, inode);
    };
    return { dirs, store, folder, file, write, read, raw, patch, unchanged };
}

for (const group of [false, true]) {
    test('Bind, attach and dismiss preserve raw JSONL and are idempotent, group=' + group, t => {
        const { folder, read, raw, patch, unchanged } = setup(t, group);
        assert.equal(patch(bind), 'bound');
        const bound = read();
        for (const extra of [bound.extra, bound.swipe_info[1].extra]) {
            assert.deepEqual(extra.storyDirector, { messageUid: 'uid', sourceSwipeId: 1, sourceDate: '12' });
        }
        unchanged(bind, 'already_bound');
        assert.equal(patch(attach), 'attached');
        unchanged(attach, 'already_attached');
        const attached = read();
        for (const extra of [attached.extra, attached.swipe_info[1].extra]) {
            assert.deepEqual(extra.media.map(item => item.url), [audio.url, url]);
            assert.equal(extra.media_index, 1);
            assert.deepEqual(extra.storyDirector.jobIds, [job.jobId]);
            assert.deepEqual(extra.storyDirector.attachedUrls, [url]);
        }
        assert.equal(patch(dismiss), 'dismissed');
        unchanged(dismiss, 'already_dismissed');
        unchanged(attach, 'dismissed');
        const removed = read();
        for (const extra of [removed.extra, removed.swipe_info[1].extra]) {
            assert.deepEqual(extra.media, [audio]);
            assert.deepEqual(extra.storyDirector.dismissedUrls, [url]);
        }
        assert.equal(removed.mes, original.mes);
        assert.deepEqual(removed.swipes, original.swipes);
        assert.deepEqual(removed.swipe_info[0], original.swipe_info[0]);
        assert.equal(removed.swipe_info[1].send_date, 12);
        assert.equal(removed.swipe_info[1].extra.note, 1);
        assert.equal(removed.extra.other, true);
        assert.ok(raw().startsWith(header) && raw().endsWith(suffix));
        assert.deepEqual(readdirSync(folder), ['sample.jsonl']);
    });
}

for (const gallery of [false, true]) {
    test('Legacy attachments survive bind, two deliveries and dismissal, gallery=' + gallery, t => {
        const { store, write, read, raw, patch, unchanged } = setup(t);
        const message = structuredClone(original);
        const file = { name: 'notes.txt', url: '/notes.txt' };
        const legacy = { image: '/second.png', video: '/clip.mp4', file };
        if (gallery) legacy.image_swipes = ['/first.png', null, '', '/second.png'];
        message.extra = { ...legacy, other: true };
        message.swipe_info[1].extra = { ...legacy, note: 1 };
        message.swipe_info[0].extra.image = '/inactive.png';
        const tail = suffix + '  { "mes": "Next", "extra": { "image": "/untouched.png" } }\r\n';
        write(message, header, tail);
        const apply = (request, status) => {
            assert.equal(patch(request), status);
            const current = read();
            assert.equal(raw(), header + JSON.stringify(current) + tail);
            assert.deepEqual(current.swipe_info[0], message.swipe_info[0]);
            assert.equal(current.swipe_info[1].extra.note, 1);
            return [current.extra, current.swipe_info[1].extra];
        };
        for (const extra of apply(bind, 'bound')) {
            for (const key of Object.keys(legacy)) assert.deepEqual(extra[key], legacy[key]);
            assert.equal(extra.media, undefined);
            assert.equal(extra.files, undefined);
        }
        const old = [{ type: 'image', url: '/second.png' }, { type: 'video', url: '/clip.mp4' }];
        if (gallery) old.unshift({ type: 'image', url: '/first.png' });
        const second = { ...attach, jobId: 'sdj-next' };
        const nextUrl = '/user/images/story-director/sdc-next/strip.png';
        store.saveJob({ ...job, jobId: second.jobId, startedAt: 3, result: { comicId: 'sdc-next', stripUrl: nextUrl } });
        for (const [request, urls] of [[attach, [url]], [second, [url, nextUrl]], [dismiss, [nextUrl]]]) {
            for (const extra of apply(request, request === dismiss ? 'dismissed' : 'attached')) {
                for (const key of Object.keys(legacy)) assert.ok(!Object.hasOwn(extra, key));
                assert.deepEqual(extra.files, [file]);
                assert.deepEqual(extra.media.slice(0, old.length), old);
                assert.deepEqual(extra.media.slice(old.length).map(item => item.url), urls);
                assert.equal(extra.media_index, extra.media.length - 1);
                assert.equal(extra.media_display, gallery ? 'gallery' : undefined);
            }
        }
        unchanged(attach, 'dismissed');
    });
}

test('Dismiss migrates legacy copies before locating a removed URL and retains the selected image', t => {
    const { write, patch, read, unchanged } = setup(t);
    patch(bind);
    const message = read();
    for (const extra of [message.extra, message.swipe_info[1].extra]) {
        Object.assign(extra, { media: [audio], image_swipes: [url, '/keep.png'], image: '/keep.png',
            files: [{ name: 'first' }], file: { name: 'second' }, video: '/clip.mp4' });
    }
    write(message);
    unchanged({ ...dismiss, urls: [movie] }, 'already_dismissed');
    assert.equal(patch(dismiss), 'dismissed');
    for (const extra of [read().extra, read().swipe_info[1].extra]) {
        assert.deepEqual(extra.media, [audio, { type: 'image', url: '/keep.png' }, { type: 'video', url: '/clip.mp4' }]);
        assert.equal(extra.media_index, 1);
        assert.deepEqual(extra.files, [{ name: 'first' }, { name: 'second' }]);
        assert.ok(!['image', 'image_swipes', 'file', 'video'].some(key => Object.hasOwn(extra, key)));
    }
});

test('Route scopes directory requirements to patch and never creates a missing chat', async t => {
    const { dirs, file } = setup(t);
    let handler;
    await init({ get() {}, post(route, fn) { if (route === '/chat/patch') handler = fn; } });
    t.after(exit);
    const post = async (directories, body) => {
        const res = { set() {}, status(code) { this.code = code; return this; }, json(data) { this.data = data; } };
        await handler({ user: { directories }, body }, res);
        return [res.code, res.data.error ?? res.data.status];
    };
    for (const key of ['chats', 'groupChats']) {
        assert.deepEqual(await post({ ...dirs, [key]: undefined }, bind), [401, 'unauthorized']);
    }
    assert.deepEqual(await post(dirs, bind), [200, 'bound']);
    assert.deepEqual(await post(dirs, { ...attach, result: {} }), [400, 'invalid_request']);
    assert.deepEqual(await post(dirs, attach), [200, 'attached']);
    assert.deepEqual(await post(dirs, dismiss), [200, 'dismissed']);
    rmSync(file);
    assert.deepEqual(await post(dirs, bind), [404, 'chat_not_found']);
    assert.deepEqual(readdirSync(path.dirname(file)), []);
});

test('Latest disk wins when an edit, attachment, swipe or append overtakes a client read', t => {
    const { write, patch, raw, read } = setup(t);
    patch(bind);
    const updated = read();
    updated.swipes[1] = updated.mes = 'Changed';
    updated.swipes.push('Next');
    updated.swipe_info.push({ extra: { keep: true } });
    updated.swipe_info[1].extra.media = [{ ...audio, url: '/swipe.ogg' }];
    updated.extra.media.push({ ...audio, url: '/other.ogg' });
    const newer = header.replace('7', '42');
    write(updated, newer, suffix + '{"mes":"New"}');
    assert.equal(patch(attach), 'attached');
    const latest = read();
    assert.deepEqual(latest.extra.media.slice(0, 2), updated.extra.media);
    assert.deepEqual(latest.swipes, updated.swipes);
    assert.equal(latest.mes, updated.mes);
    assert.deepEqual(latest.swipe_info[2], updated.swipe_info[2]);
    assert.ok(latest.swipe_info[1].extra.media.some(item => item.url === '/swipe.ogg'));
    assert.ok(raw().startsWith(newer));
    assert.equal(patch(dismiss), 'dismissed');
    assert.ok(raw().endsWith(suffix + '{"mes":"New"}'));
    assert.deepEqual(read().extra.media, updated.extra.media);
    assert.ok(read().swipe_info[1].extra.media.some(item => item.url === '/swipe.ogg'));
});

test('Ungrouped messages without swipe arrays and numeric dates bind safely', t => {
    const { write, patch, read } = setup(t);
    write({ mes: 'Garden', send_date: 12 });
    const single = { ...binding, swipeId: 0 };
    assert.equal(patch({ ...bind, binding: single }), 'bound');
    assert.equal(read().swipe_info, undefined);
    assert.equal(read().extra.storyDirector.sourceDate, '12');
});

for (const format of ['no-swipes', 'no-swipe-info', 'short-swipe-info']) {
    test('Legacy ' + format + ' keeps its disk shape across two deliveries and dismissal', t => {
        const { store, write, read, raw, patch, unchanged } = setup(t);
        const message = structuredClone(original);
        if (format === 'short-swipe-info') message.swipe_info.pop();
        else delete message.swipe_info;
        if (format === 'no-swipes') {
            delete message.swipes;
            delete message.swipe_id;
        }
        write(message);
        const target = { ...binding, swipeId: message.swipe_id ?? 0 };
        const next = { comicId: 'sdc-next', stripUrl: '/user/images/story-director/sdc-next/strip.png' };
        store.saveJob({ ...job, binding: target });
        store.saveJob({ ...job, binding: target, jobId: 'sdj-next', startedAt: 3, result: next });
        for (const [request, status, urls] of [
            [bind, 'bound', []], [attach, 'attached', [url]],
            [{ ...attach, jobId: 'sdj-next' }, 'attached', [url, next.stripUrl]],
            [dismiss, 'dismissed', [next.stripUrl]],
        ]) {
            assert.equal(patch({ ...request, binding: target }), status);
            const saved = read();
            assert.deepEqual({ ...saved, extra: message.extra }, message);
            assert.equal(saved.extra.storyDirector.sourceSwipeId, target.swipeId);
            assert.deepEqual(saved.extra.media.map(item => item.url), [audio.url, ...urls]);
            assert.equal(raw(), header + JSON.stringify(saved) + suffix);
        }
        assert.deepEqual(read().extra.storyDirector.dismissedUrls, [url]);
        unchanged({ ...attach, binding: target }, 'dismissed');
    });
}

for (const group of [false, true]) {
    test('Header validation preserves supported legacy headers, group=' + group, t => {
        const { write, raw, patch } = setup(t, group);
        const valid = [{ chat_metadata: null }];
        if (!group) valid.push({ user_name: 'User' }, { character_name: 'Guide' });
        for (const row of valid) {
            const head = JSON.stringify(row) + '\r\n';
            write(original, head);
            assert.equal(patch(bind), 'bound');
            assert.ok(raw().startsWith(head));
        }
    });

    test('Malformed headers fail closed before replacement, group=' + group, t => {
        const { write, raw, patch } = setup(t, group);
        const invalid = [null, [], { name: 'Guide' }, { mes: '', chat_metadata: {} },
            ...['text', 0, false, []].map(chat_metadata => ({ user_name: 'User', chat_metadata }))];
        if (group) invalid.push({ user_name: 'User', character_name: 'Guide' });
        for (const row of invalid) {
            write(original, JSON.stringify(row) + '\n');
            const before = raw();
            assert.throws(() => patch(bind), { status: 409, message: 'chat_unreadable' });
            assert.equal(raw(), before);
        }
    });
}

test('Incomplete snapshot repairs are limited to renderable assistant candidates', t => {
    const { write, unchanged } = setup(t);
    for (const fields of [{ is_user: true }, { extra: { isSmallSys: true } }, { swipes: undefined }]) {
        write({ ...original, ...fields, swipe_info: [] });
        unchanged(bind, 409);
    }
});

test('Reject traversal, reserved names, malformed bindings, operations and arbitrary media', () => {
    for (const value of ['..', '../other', 'a\\b', 'a\0b', 'CON', 'lpt1.log', 'bad:', 'a?', 'a.', 'a ', 'a'.repeat(256)]) {
        for (const key of ['chatId', 'characterAvatar']) {
            const field = key === 'chatId' ? value : value + '.png';
            assert.throws(() => validateChatPatch({ ...bind, binding: { ...binding, [key]: field } }), { status: 400 });
        }
    }
    for (const body of [{}, { ...bind, op: 'write' }, { ...bind, extra: {} }, { ...bind, expected: { mes: 'Garden' } },
        { ...bind, binding: { ...binding, messageIndex: -1 } }, { ...bind, binding: { ...binding, swipeId: 1.5 } },
        { ...attach, jobId: 'bad' }, { ...attach, result: {} }, { ...dismiss, urls: [] },
        { ...dismiss, urls: [url, audio.url] }, { ...dismiss, urls: [url + '?x'] }]) {
        assert.throws(() => validateChatPatch(body), { status: 400 });
    }
});

test('Reject links, junctions and paths outside the configured account root', t => {
    const { dirs, store, file, folder, raw } = setup(t);
    const before = raw();
    const linked = path.join(dirs.chats, 'alias');
    symlinkSync(folder, linked, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => patchChat(dirs, store, { ...bind, binding: { ...binding, characterAvatar: 'alias.png' } }), { status: 400 });
    assert.throws(() => patchChat({ ...dirs, chats: path.dirname(dirs.root) }, store, bind), { status: 400 });
    linkSync(file, path.join(folder, 'other.jsonl'));
    assert.throws(() => patchChat(dirs, store, bind), { status: 409 });
    assert.equal(raw(), before);
});

test('Reject invalid UTF-8, damaged headers and any broken non-empty row without replacement', t => {
    const { file, raw, patch } = setup(t);
    const good = raw();
    for (const text of ['', '{}\n{}', good + 'oops', good + 'null', good.replace('Garden', 'Gar\nden'),
        Buffer.concat([Buffer.from(good), Buffer.from([255])])]) {
        writeFileSync(file, text);
        assert.throws(() => patch(bind), { status: 409, message: 'chat_unreadable' });
        assert.deepEqual(readFileSync(file), Buffer.from(text));
    }
});

test('Binding checks text, date, index, avatar, UID uniqueness and exact swipe before writing', t => {
    const { write, unchanged } = setup(t);
    for (const changes of [{ mes: 'New' }, { send_date: null }, { swipe_id: 0 }, { original_avatar: 'other.png' },
        { extra: { storyDirector: { messageUid: 'other' } } }]) {
        write({ ...original, ...changes });
        unchanged(bind, 409);
    }
    write(original, header, '\n{"extra":{"storyDirector":{"messageUid":"uid"}}}');
    unchanged(bind, 409);
    unchanged({ ...bind, binding: { ...binding, messageIndex: 20 } }, 409);
});

test('Only completed, matching server jobs can supply artwork', t => {
    const { patch, store, unchanged } = setup(t);
    patch(bind);
    for (const changes of [{ state: 'failed' }, { result: { comicId: 'sdc-test', stripUrl: audio.url } },
        ...['chatId', 'messageUid', 'characterAvatar', 'swipeId'].map(k => ({ binding: { ...binding, [k]: 'other' } }))]) {
        store.saveJob({ ...job, ...changes });
        unchanged(attach, 409);
    }
    unchanged({ ...attach, jobId: 'sdj-missing' }, 404);
});

test('A pending dismissal blocks only its own group and survives late delivery', t => {
    const { patch, store, unchanged } = setup(t, true);
    patch(bind);
    store.updateDismissal({ binding: { ...identity, groupId: 'team' }, url });
    unchanged(attach, 'dismissed');
    store.updateDismissal({ binding: { ...identity, groupId: 'team' }, url }, true);
    store.updateDismissal({ binding: identity, url });
    assert.equal(patch(attach), 'attached');
});

test('Only delivery accepts a proven renumbered swipe, with no index fallback', t => {
    const { patch, read, write, unchanged } = setup(t);
    patch(bind);
    const target = read();
    write(target, header, '\n' + JSON.stringify(target));
    unchanged(attach, 409);
    unchanged(dismiss, 409);
    target.swipe_id = 0;
    write(target);
    unchanged(attach, 409);
    target.swipes.shift();
    target.swipe_info.shift();
    write(target);
    unchanged(dismiss, 409);
    assert.equal(patch(attach), 'attached');
    assert.equal(read().swipe_info[0].extra.media.at(-1).url, url);
});

test('Video delivery repairs partial snapshots and dismissal removes a swipe-only copy', t => {
    const { store, patch, write, read } = setup(t);
    patch(bind);
    patch(attach);
    const video = { ...job, jobId: 'sdj-video', kind: 'video', result: {
        comicId: 'sdc-test', videoId: 'sdv-test', videoUrl: movie,
    } };
    store.saveJob(video);
    const request = { ...attach, jobId: video.jobId };
    assert.equal(patch(request), 'attached');
    const partial = read();
    partial.swipe_info[1].extra.media.pop();
    write(partial);
    assert.equal(patch(request), 'attached');
    const next = read();
    next.extra.media.pop();
    write(next);
    assert.equal(patch({ ...dismiss, urls: [movie] }), 'dismissed');
    for (const extra of [read().extra, read().swipe_info[1].extra]) {
        assert.deepEqual(extra.media.map(m => m.url), [audio.url, url]);
        assert.equal(extra.storyDirector.videoUrl, undefined);
        assert.equal(extra.storyDirector.stripUrl, url);
    }
});
