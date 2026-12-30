import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { setImmediate as flush } from 'node:timers/promises';
import { Script } from 'node:vm';
import { Jobs } from '../../../plugins/story-director/jobs.mjs';
import { migrateMediaToArray, patchJsonl } from '../../../plugins/story-director/chat-store.mjs';
import { validateDismissal } from '../../../plugins/story-director/contract.mjs';
import { api as browserApi, ApiError, chinese } from '../api.js';
import * as binding from '../binding.js';
import * as config from '../config.js';

// Exercise the entry point and the public job store contract without a host installation.
// Each reload gets fresh module state. The server outlives even an empty tab.
const entry = new Script(readFileSync(new URL('../index.js', import.meta.url), 'utf8')
    .replace(/^import [^;]+;$/gm, '').replace(/^export /gm, ''), { filename: 'index.js' });
const noop = () => {};
const copy = structuredClone;
const settle = async () => { await flush(); await flush(); };
const media = extra => (extra.media ?? []).map(item => item.url);
const active = message => message.swipe_info[message.swipe_id].extra;
const row = { isConnected: true, getAttribute: () => '0', querySelector: () => null };
const chatId = 'fixture';
const unrelated = { type: 'audio', url: '/unrelated.mp3' };

function removeSwipes(message) {
    for (const key of ['swipe_id', 'swipes', 'swipe_info']) delete message[key];
}

function fixture({ group = false, single = false, legacyServer = false } = {}) {
    const jobs = new Jobs({ moss: {}, planner: {} });
    const records = new Map();
    const store = {
        job: id => copy(records.get(id)), list: () => copy([...records.values()]),
        saveJob: job => records.set(job.jobId, copy(job)),
    };
    const f = {
        disk: [{ mes: 'Garden', original_avatar: 'bot.png', swipe_id: 1, swipes: ['Forest', 'Garden'],
            swipe_info: [{ extra: { other: 1 } }, { extra: {} }], extra: { unrelated: 'kept' } }],
        storage: new Map(), timers: new Map(), writes: [], requests: [], deleted: [], submissions: [],
        acks: [], attempts: 0, renders: 0, decorations: 0, saves: 0,
        dismissals: [], warnings: [], dismissalAcks: [], selected: [],
        get message() { return this.ctx.chat[0]; },
    };
    const api = {
        capabilities: async () => config.fallbackCapabilities,
        health: async () => ({ readyForArt: true }),
        savedChat: async () => {
            const snapshot = copy(f.disk);
            if (f.rawHeader) snapshot.unshift(copy(f.rawHeader));
            else if (f.header) snapshot.unshift({ chat_metadata: copy(f.header) });
            if (f.holdRead && f.saves === 2) {
                return new Promise(resolve => { f.releaseRead = () => resolve(snapshot); });
            }
            return snapshot;
        },
        comic: async comicId => {
            f.selected.push(comicId);
            return { comicId, ...binding.defaults };
        },
        submitComic: async body => {
            const id = f.submissions.push(body);
            const jobId = 'sdj-' + id;
            const comicId = 'sdc-' + id;
            const layout = body.options.layout ?? '3panel';
            const stripUrl = '/user/images/story-director/' + comicId + (layout === 'single' ? '/panel-1.png' : '/strip.png');
            store.saveJob({ jobId, binding: body.binding, state: 'completed', kind: 'comic', startedAt: f.startedAt ?? id,
                result: { comicId, stripUrl, comic: { layout } } });
            return { jobId, state: 'planning' };
        },
        submitVideo: async ({ binding, comicId }) => {
            const jobId = 'sdj-video';
            store.saveJob({ jobId, binding, state: 'completed', kind: 'video', startedAt: 2,
                result: { comicId, videoId: 'sdv-test', videoUrl: '/user/files/story-director/sdv-test.mp4' } });
            return { jobId, state: 'preparing' };
        },
        job: async id => jobs.get(store, id),
        pending: async id => ({ jobs: jobs.list(store, { chatId: id, pendingOnly: '1' }) }),
        ack: async id => {
            f.attempts++;
            if (f.dropAck) throw new Error('offline');
            f.acks.push(id);
            return jobs.ack(store, id);
        },
    };
    const matches = (a, b) => binding.sameTarget(a.binding, b.binding) &&
        a.binding.groupId === b.binding.groupId && a.url === b.url;
    if (!legacyServer) Object.assign(api, {
        patchChat: async (body, signal, groupId) => {
            signal.throwIfAborted();
            if (f.paused) return;
            const request = copy(body);
            if (groupId != null) request.binding.groupId = String(groupId);
            const head = f.rawHeader ?? { chat_metadata: f.header ?? {} };
            const bytes = Buffer.from([head, ...f.disk].map(row => JSON.stringify(row)).join('\n'));
            const { output, result } = patchJsonl(bytes, request, { ...store, dismissals: () => copy(f.dismissals) });
            if (output !== bytes) {
                f.writes.push(body.binding.chatId);
                if (++f.saves === f.skipSave || f.skipAll) return;
                const [header, ...snapshot] = output.toString().split('\n').map(line => JSON.parse(line));
                if (f.rawHeader) f.rawHeader = header;
                else if (f.header) f.header = header.chat_metadata;
                if (f.staleSwipe) snapshot[0].swipe_info = copy(f.disk[0].swipe_info);
                f.disk = snapshot;
            }
            return result;
        },
        dismissals: async id => ({ dismissals: copy(f.dismissals.filter(d => d.binding.chatId === id)) }),
        dismiss: async entry => {
            if (!f.dismissals.some(d => matches(d, entry))) f.dismissals.push(validateDismissal(copy(entry)));
            return { ok: true };
        },
        ackDismissal: async entry => {
            f.dismissalAcks.push(validateDismissal(copy(entry)));
            f.dismissals = f.dismissals.filter(d => !matches(d, entry));
            return { ok: true };
        },
    });

    function load() {
        f.timers.clear();
        const listeners = new Map();
        const eventSource = {
            on(type, fn) { listeners.set(type, [...(listeners.get(type) ?? []), fn]); },
            async emit(type, ...args) { for (const fn of listeners.get(type) ?? []) await fn(...args); },
        };
        const ctx = f.ctx = {
            chat: copy(f.disk), chatId, characterId: 0, characters: [{ avatar: 'bot.png', name: 'Guide' }],
            chatMetadata: copy(f.header),
            groupId: group ? 'group' : null, groups: [{ id: 'group', members: ['bot.png'] }],
            eventSource, eventTypes: new Proxy({}, { get: (_, name) => name }), uuidv4: () => 'fixture-uid',
            t: String.raw, extensionSettings: { storyDirector: { enabled: !f.reloadDisabled, layout: single ? 'single' : '3panel' } },
            renderExtensionTemplateAsync: async () => '', saveSettingsDebounced: noop,
            ensureMessageMediaIsArray: message => migrateMediaToArray(message.extra),
            appendMediaToMessage: () => f.renders++,
            async saveChat() {
                if (f.paused) return;
                f.writes.push(ctx.chatId);
                if (++f.saves === f.skipSave || f.skipAll) return;
                const snapshot = copy(ctx.chat);
                if (ctx.chatMetadata) f.header = copy(ctx.chatMetadata);
                if (f.staleSwipe) snapshot[0].swipe_info = copy(f.disk[0].swipe_info);
                f.disk = snapshot;
            },
        };
        const app = f.app = {
            ...binding, ...config, ApiError, chinese, SCROLL_BEHAVIOR: { KEEP: 'keep' },
            api: Object.fromEntries(Object.entries(api).map(([name, fn]) => [name, (...args) => {
                f.requests.push(name);
                return fn(...args);
            }])),
            sessionStorage: {
                get length() { return f.storage.size; },
                key: index => [...f.storage.keys()][index],
                getItem: key => f.storage.get(key) ?? null,
                setItem: (key, value) => f.storage.set(key, value),
                removeItem: key => f.storage.delete(key),
            },
            syncMesToSwipe(index) {
                const message = ctx.chat[index];
                const swipe = message.swipe_info?.[message.swipe_id];
                if (swipe) swipe.extra = copy(message.extra);
            },
            SillyTavern: { getContext: () => ctx }, window: new EventTarget(), jQuery: node => node,
            document: { addEventListener: noop, getElementById: noop,
                querySelectorAll: s => s === '#chat .mes[mesid]' ? [row] : [],
                querySelector: s => s.startsWith('#chat .mes[') ? row : null },
            MutationObserver: class {
                constructor(callback) { f.mutate = callback; }
                observe() {}
            },
            showIssue: assert.fail,
            decorate: (_, visible) => { f.decorations++; f.tools = visible; },
            openComicPicker: (comics, choose) => f.picker = {
                comics, choose, open: true, addEventListener: noop, close() { this.open = false; },
            },
            openStudio: (binding, comic) => f.studio = { binding, comicId: comic.comicId, setCapabilities: noop,
                dialog: { open: true, addEventListener: noop, close() { this.open = false; } } },
            mountControls: () => {
                f.stale = false;
                return { setStale: value => { f.stale = value; },
                    setCapabilities: noop, settingsPanel: noop, setHealth: noop, refresh: noop };
            },
            createProgress: () => ({ update: noop, node: { remove: noop } }),
            AbortController, structuredClone, toastr: { warning: text => f.warnings.push(text), info: noop, success: noop, error: assert.fail },
            setInterval: noop,
            setTimeout(fn, ms) {
                if (!ms) return setImmediate(fn);
                f.timers.set(fn, ms);
                return fn;
            },
            clearTimeout(timer) { if (!f.timers.delete(timer)) clearImmediate(timer); },
        };
        entry.runInNewContext(app);
    }
    load();
    f.emit = async (...args) => { await f.ctx.eventSource.emit(...args); await settle(); };
    f.reload = async () => { load(); await f.emit('APP_READY'); };
    f.fresh = () => { f.storage = new Map(); load(); };
    f.online = async () => { f.app.window.dispatchEvent(new Event('online')); await settle(); };
    f.generate = async options => { await f.app.submit(binding.createBinding(f.ctx, 0), options ?? {}); await settle(); };
    f.select = id => {
        const message = f.message;
        message.swipe_id = id;
        message.mes = message.swipes[id];
        message.extra = copy(active(message));
    };
    f.branch = id => {
        const message = copy(f.message);
        if (id != null) {
            message.swipe_id = id;
            message.extra = copy(active(message));
        }
        return message;
    };
    f.remove = async ({ index = 0, all = false, server = false, cancel = false } = {}) => {
        // ST closes the popup, edits the gallery, deletes files, then tries to save.
        // Keeping files or failing to delete one suppresses the corresponding media event.
        await f.ctx.eventSource.emit('POPUP_CLOSED', {
            value: cancel ? null : 1, inputResults: new Map([['delete_media_files_checkbox', server]]),
        });
        if (cancel) return settle();
        const { extra } = f.message;
        const removed = extra.media.splice(index, 1);
        if (extra.media_index === index) extra.media_index = Math.max(0, index - 1);
        if (all) {
            removed.push(...extra.media);
            delete extra.media;
            delete extra.inline_image;
        }
        if (server && !f.fileError) {
            for (const { url } of removed) {
                f.deleted.push(url);
                await f.ctx.eventSource.emit('MEDIA_ATTACHMENT_DELETED', url);
            }
        }
        await f.ctx.saveChat();
        await settle();
    };
    f.advance = async () => {
        const ms = Math.min(...f.timers.values());
        assert.ok(Number.isFinite(ms), 'expected a pending timer');
        for (const [fn, delay] of [...f.timers]) {
            if (delay > ms) f.timers.set(fn, delay - ms);
            else if (f.timers.delete(fn)) fn();
        }
        await settle();
        return ms;
    };
    return f;
}

test('1. A silently skipped UID save blocks submission and ACK', async () => {
    const f = fixture();
    f.skipSave = 1;
    await f.generate();
    assert.equal(f.disk[0].extra.storyDirector, undefined);
    assert.equal(f.submissions.length, 0);
    assert.equal(f.attempts, 0);
});

test('2. A failed attachment save leaves the job pending', async () => {
    const f = fixture();
    f.skipSave = 2;
    await f.generate();
    assert.equal(f.submissions.length, 1);
    assert.equal(media(f.message.extra).length, 1);
    assert.deepEqual(media(f.disk[0].extra), []);
    assert.equal(f.disk[0].extra.storyDirector.dismissedUrls, undefined);
    assert.equal(f.attempts, 0);
});

test('3. Reload repairs the message and swipe before ACK', async () => {
    const f = fixture();
    f.skipSave = 2;
    await f.generate();
    await f.reload();
    assert.equal(media(f.disk[0].extra).length, 1);
    assert.deepEqual(media(active(f.disk[0])), media(f.disk[0].extra));
    assert.deepEqual(f.acks, ['sdj-1']);
});

test('4. Reconnect and recovery keep one attachment', async () => {
    const f = fixture();
    f.dropAck = true;
    await f.generate();
    await f.online();
    await f.emit('CHAT_CHANGED');
    assert.equal(media(f.message.extra).length, 1);
    assert.equal(f.renders, 1);
    assert.equal(f.attempts, 3);
});

test('5. A different swipe or chat cannot receive or dismiss a pending result', async () => {
    const f = fixture();
    f.skipSave = 2;
    await f.generate();
    f.ctx.chat = copy(f.disk);
    f.select(0);
    await f.emit('MESSAGE_SWIPED', 0);
    assert.deepEqual(f.message.extra, { other: 1 });
    f.select(1);
    f.ctx.chatId = 'another';
    await f.emit('CHAT_CHANGED');
    assert.deepEqual(media(f.message.extra), []);
    assert.deepEqual(f.acks, []);
    await f.reload();
    assert.deepEqual(f.acks, ['sdj-1']);
});

test('6. Delete all after ACK in a group with a single image', async () => {
    const f = fixture({ group: true, single: true });
    await f.generate();
    assert.equal(f.message.extra.storyDirector.layout, 'single');
    assert.match(media(f.message.extra)[0], /panel-1\.png$/);
    assert.deepEqual(f.acks, ['sdj-1']);
    await f.remove({ all: true, server: true });
    await f.reload();
    assert.equal(f.deleted.length, 1);
    assert.deepEqual(media(f.message.extra), []);
    assert.deepEqual(f.acks, ['sdj-1']);
});

test('7. Retry a lost ACK without rendering again', async () => {
    const f = fixture();
    f.dropAck = true;
    await f.generate();
    f.dropAck = false;
    await f.online();
    await f.online();
    assert.equal(f.attempts, 2);
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.equal(f.renders, 1);
    assert.equal(media(f.disk[0].extra).length, 1);
});

test('8. Deletion before ACK survives save failures, file errors, edits and delayed reads', async () => {
    for (const mode of ['save', 'ack', 'server', 'error', 'updated', 'race', 'recovery']) {
        const f = fixture({ group: mode === 'error' });
        f.skipSave = mode === 'save' ? 2 : 0;
        f.holdRead = mode === 'race';
        f.dropAck = !f.holdRead;
        f.fileError = mode === 'error';
        await f.generate();
        const [url] = media(f.message.extra);
        assert.ok(url);
        if (mode === 'updated') {
            f.message.extra.media.splice(0, 1);
            f.app.syncMesToSwipe(0);
            await f.emit('MESSAGE_UPDATED', 0);
        } else if (mode === 'recovery') {
            delete f.message.extra.media;
            await f.online();
        } else {
            await f.remove({ server: mode === 'server' || mode === 'error', all: mode === 'ack' });
        }
        if (f.holdRead) {
            f.releaseRead();
            await settle();
            assert.equal(f.attempts, 0);
            f.dropAck = true;
        }
        for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
            assert.deepEqual(extra.storyDirector.dismissedUrls, [url], mode);
        }
        assert.deepEqual(f.acks, []);
        await f.reload();
        assert.equal(f.renders, 1, mode);
        assert.deepEqual(media(f.message.extra), []);
        f.dropAck = false;
        await f.online();
        await f.reload();
        assert.deepEqual(f.acks, ['sdj-1'], mode);
        assert.equal(f.renders, 1, mode);
        assert.deepEqual(media(active(f.disk[0])), []);
    }

    const video = fixture();
    await video.generate();
    const [image] = media(video.message.extra);
    video.dropAck = true;
    await video.generate({ video: { comicId: 'sdc-1' } });
    assert.match(media(video.message.extra)[1], /\.mp4$/);
    await video.remove({ index: 1, server: true });
    video.dropAck = false;
    await video.reload();
    assert.deepEqual(video.acks, ['sdj-1', 'sdj-video']);
    assert.equal(video.renders, 2);
    assert.deepEqual(media(video.message.extra), [image]);
    assert.deepEqual(media(active(video.message)), [image]);

    const plain = fixture();
    removeSwipes(plain.message);
    plain.disk = copy(plain.ctx.chat);
    plain.dropAck = true;
    await plain.generate();
    await plain.reload();
    await plain.remove();
    plain.dropAck = false;
    await plain.reload();
    assert.deepEqual(plain.acks, ['sdj-1']);
    assert.equal(plain.renders, 1);
    assert.deepEqual(media(plain.message.extra), []);
});

test('9. Branches use the corrected active swipe and preserve siblings and unrelated media', async () => {
    const f = fixture();
    f.message.extra.media = [unrelated];
    f.disk = copy(f.ctx.chat);
    await f.generate();
    await f.generate();
    const before = media(f.message.extra);
    assert.equal(before.length, 3);
    assert.equal(f.acks.length, 2);
    await f.remove({ index: 1, cancel: true });
    assert.deepEqual(media(f.message.extra), before);
    assert.equal(f.message.extra.storyDirector.dismissedUrls, undefined);
    await f.remove({ index: 1 });
    for (let pass = 0; pass < 2; pass++) {
        for (const swipe of [null, 1]) {
            const branch = f.branch(swipe);
            assert.deepEqual(media(branch.extra), [unrelated.url, before[2]]);
            assert.deepEqual(media(active(branch)), media(branch.extra));
            assert.deepEqual(branch.extra.storyDirector.dismissedUrls, [before[1]]);
            assert.equal(branch.extra.unrelated, 'kept');
        }
        assert.deepEqual(f.branch(0).extra, { other: 1 });
        await f.reload();
    }
    await f.generate();
    assert.equal(f.acks.length, 3);
    assert.equal(media(f.message.extra).length, 3);
    assert.ok(!media(active(f.message)).includes(before[1]));
    f.disk[0].extra.media.splice(1, 1);
    await f.reload();
    assert.deepEqual(media(f.branch(1).extra), media(f.message.extra));
    assert.ok(!media(f.branch(1).extra).includes(before[2]));
});

for (const group of [false, true]) {
    for (const single of [true, false]) {
        test('A. Video and reroll use the surviving image, group=' + group + ', single=' + single, async () => {
            const f = fixture({ group, single });
            await f.generate();
            await f.generate();
            const [first, second] = media(f.message.extra);
            await f.remove({ index: 1, server: true });
            await f.reload();
            assert.deepEqual(media(f.message.extra), [first]);
            assert.deepEqual(f.deleted, [second]);
            let requested;
            f.app.api.comic = async id => { requested = id; return { comicId: id }; };
            await f.app.choosePanel(row);
            assert.equal(requested, 'sdc-1');
            for (const extra of [f.disk[0].extra, active(f.disk[0]), f.branch(1).extra]) {
                assert.equal(extra.storyDirector.comicId, 'sdc-1');
                assert.equal(extra.storyDirector.stripUrl, first);
                assert.equal(extra.storyDirector.layout, single ? 'single' : '3panel');
            }
            const request = binding.comicRequest(f.ctx, binding.createBinding(f.ctx, 0), binding.defaults, 1);
            assert.equal(request.options.rerollComicId, 'sdc-1');
        });
    }
    for (const swipes of [true, false]) for (const reopen of [false, true]) {
        test('B. Disabled delete, group=' + group + ', swipes=' + swipes + ', reopen=' + reopen, async () => {
            const f = fixture({ group, single: true });
            if (!swipes) removeSwipes(f.message);
            f.disk = copy(f.ctx.chat);
            f.dropAck = true;
            await f.generate();
            const [url] = media(f.message.extra);
            f.app.change('enabled', false);
            const requests = f.requests.length;
            const decorations = f.decorations;
            const writes = f.writes.length;
            await f.remove({ server: true });
            assert.deepEqual(f.deleted, [url]);
            assert.deepEqual(media(f.disk[0].extra), []);
            assert.deepEqual(f.disk[0].extra.storyDirector.attachedUrls, [url]);
            assert.deepEqual(f.disk[0].extra.storyDirector.dismissedUrls, [url]);
            if (reopen) {
                f.reloadDisabled = true;
                await f.reload();
                f.reloadDisabled = false;
            }
            assert.deepEqual(f.requests.slice(requests), ['dismiss', 'savedChat', 'ackDismissal',
                ...(reopen ? ['dismissals'] : [])]);
            assert.equal(f.decorations, decorations);
            assert.equal(f.writes.length, writes + 1);
            f.dropAck = false;
            f.app.change('enabled', true);
            await settle();
            await f.reload();
            assert.deepEqual(media(f.message.extra), []);
            assert.equal(f.renders, 1);
            assert.deepEqual(f.acks, ['sdj-1']);
            assert.equal(f.storage.size, 0);
        });
    }
}

for (const pause of [false, true]) for (const drop of [false, true]) {
    test('C. Native delete and reload, pause=' + pause + ', lost ACK=' + drop, async () => {
        const f = fixture({ single: true });
        f.dropAck = drop;
        await f.generate();
        const [url] = media(f.message.extra);
        f.paused = pause;
        await f.remove({ server: true });
        f.paused = false;
        assert.deepEqual(f.deleted, [url]);
        assert.equal(media(f.disk[0].extra).includes(url), pause);
        if (pause) {
            const [entry] = JSON.parse(f.storage.get('storyDirector.pendingDeletions'));
            assert.deepEqual(entry, { chatId, characterAvatar: 'bot.png', messageUid: 'fixture-uid',
                swipeId: 1, url, jobIds: ['sdj-1'] });
        }
        f.dropAck = false;
        await f.reload();
        for (const extra of [f.message.extra, f.disk[0].extra, active(f.disk[0])]) {
            assert.deepEqual(media(extra), []);
            assert.equal(extra.storyDirector.comicId, undefined);
            assert.deepEqual(extra.storyDirector.dismissedUrls, [url]);
        }
        assert.equal(f.storage.size, 0);
        assert.deepEqual(f.acks, ['sdj-1']);
    });
}

test('A. Removing the last comic clears all actions while keeping its video', async () => {
    const f = fixture({ single: true });
    await f.generate();
    await f.generate({ video: { comicId: 'sdc-1' } });
    assert.equal(f.tools, true);
    await f.remove({ server: true });
    assert.equal(f.tools, false);
    await f.reload();
    assert.equal(f.tools, false);
    assert.equal(media(f.message.extra).length, 1);
    assert.match(media(f.message.extra)[0], /\.mp4$/);
    for (const extra of [f.message.extra, active(f.disk[0])]) {
        assert.deepEqual(extra.storyDirector.comics, []);
        for (const key of ['comicId', 'stripUrl', 'layout', 'comicStartedAt']) {
            assert.equal(extra.storyDirector[key], undefined);
        }
    }
    f.app.paint(row, 1);
    await f.app.choosePanel(row);
    await settle();
    assert.ok(!f.requests.includes('comic'));
    assert.equal(f.submissions.length, 1);
});

test('A. The newest surviving generation wins even if an older job completed last', async () => {
    const f = fixture();
    f.startedAt = 20;
    await f.generate();
    f.startedAt = 30;
    f.app.change('layout', 'single');
    await f.generate();
    f.startedAt = 10;
    await f.generate();
    const [first] = media(f.message.extra);
    assert.equal(f.message.extra.storyDirector.comicId, 'sdc-2');
    await f.remove({ index: 1 });
    await f.reload();
    const info = f.message.extra.storyDirector;
    assert.equal(info.comicId, 'sdc-1');
    assert.equal(info.comicStartedAt, 20);
    assert.equal(info.layout, '3panel');
    assert.deepEqual(info.comics[0], { comicId: 'sdc-1', stripUrl: first, layout: '3panel', startedAt: 20 });
    assert.deepEqual(info.comics.map(c => c.comicId), ['sdc-1', 'sdc-3']);
});

test('A. A direct reroll rechecks an older gallery before fetching its comic', async () => {
    const f = fixture();
    await f.generate();
    await f.generate();
    const [first] = media(f.message.extra);
    for (const extra of [f.message.extra, active(f.message)]) {
        delete extra.storyDirector.comics;
        delete extra.storyDirector.attachedUrls;
    }
    await f.ctx.saveChat();
    f.message.extra.media.splice(1, 1);
    const requested = [];
    f.app.api.comic = async id => { requested.push(id); return binding.defaults; };
    f.app.paint(row, 3);
    await settle();
    assert.deepEqual(requested, ['sdc-1']);
    assert.equal(f.submissions.at(-1).options.rerollComicId, 'sdc-1');
    assert.equal(f.message.extra.storyDirector.comicId, 'sdc-3');
    await f.remove({ index: 1 });
    assert.equal(active(f.disk[0]).storyDirector.stripUrl, first);
});

test('B. Persisted attachment history detects an older deletion without an event, swipe or tab entry', async () => {
    const f = fixture({ single: true });
    removeSwipes(f.message);
    f.disk = copy(f.ctx.chat);
    f.dropAck = true;
    await f.generate();
    await f.generate();
    const [removed, kept] = media(f.disk[0].extra);
    f.disk[0].extra.media.shift();
    delete f.disk[0].extra.storyDirector.comics;
    const before = copy(f.disk);
    const writes = f.writes.length;
    f.dropAck = false;
    await f.reload();
    assert.equal(f.renders, 2);
    assert.deepEqual(f.acks, ['sdj-1', 'sdj-2']);
    assert.deepEqual(f.message.extra.storyDirector.dismissedUrls, [removed]);
    assert.equal(f.writes.length, writes);
    assert.deepEqual(f.disk, before);
    assert.deepEqual(media(f.disk[0].extra), [kept]);
    assert.equal(f.disk[0].extra.storyDirector.comicId, 'sdc-2');
});

test('B. A never-saved attachment with no snapshot recovers after a disabled reload', async () => {
    const f = fixture({ group: true, single: true });
    removeSwipes(f.message);
    f.disk = copy(f.ctx.chat);
    f.skipSave = 2;
    await f.generate();
    const [url] = media(f.message.extra);
    assert.equal(f.disk[0].extra.storyDirector.attachedUrls, undefined);
    assert.equal(f.attempts, 0);
    f.reloadDisabled = true;
    await f.reload();
    f.app.change('enabled', true);
    await settle();
    assert.deepEqual(media(f.disk[0].extra), [url]);
    assert.deepEqual(f.disk[0].extra.storyDirector.attachedUrls, [url]);
    assert.equal(f.disk[0].extra.storyDirector.dismissedUrls, undefined);
    assert.deepEqual(f.acks, ['sdj-1']);
});

test('C. A hung save times out and the retry verifies the message and active swipe', async () => {
    const f = fixture({ group: true });
    await f.generate();
    const [url] = media(f.message.extra);
    delete f.app.api.patchChat;
    const save = f.ctx.saveChat;
    f.ctx.saveChat = () => new Promise(() => {});
    f.message.extra.media.splice(0, 1);
    await f.emit('MESSAGE_UPDATED', 0);
    assert.ok(f.storage.size);
    assert.equal(await f.advance(), 60000);
    assert.deepEqual(media(f.disk[0].extra), [url]);
    f.ctx.saveChat = save;
    await f.advance();
    for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
        assert.deepEqual(media(extra), []);
        assert.deepEqual(extra.storyDirector.dismissedUrls, [url]);
    }
    assert.equal(f.storage.size, 0);
    assert.equal(f.timers.size, 0);
});

test('C. A stale disk swipe blocks ACK until a verified retry', async () => {
    const f = fixture();
    f.dropAck = true;
    await f.generate();
    const [url] = media(f.message.extra);
    f.staleSwipe = true;
    await f.remove({ server: true });
    f.dropAck = false;
    await f.reload();
    assert.deepEqual(media(f.disk[0].extra), []);
    assert.deepEqual(media(active(f.disk[0])), [url]);
    assert.ok(f.storage.size);
    assert.deepEqual(f.acks, []);
    f.staleSwipe = false;
    await f.advance();
    assert.deepEqual(media(active(f.disk[0])), []);
    assert.equal(f.storage.size, 0);
    assert.deepEqual(f.acks, ['sdj-1']);
});

test('C. A deleted result stays dismissed even when neither attachment nor deletion was saved', async () => {
    const f = fixture();
    f.skipSave = 2;
    await f.generate();
    const [url] = media(f.message.extra);
    const before = copy(f.disk);
    const writes = f.writes.length;
    f.paused = true;
    await f.remove({ server: true });
    assert.equal(f.disk[0].extra.storyDirector.jobIds, undefined);
    assert.deepEqual(active(f.message).storyDirector.dismissedUrls, [url]);
    assert.equal(f.dismissalAcks.length, 1);
    assert.equal(f.storage.size, 0);
    f.paused = false;
    await f.reload();
    assert.equal(f.renders, 1);
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.equal(f.writes.length, writes);
    assert.deepEqual(f.disk, before);
    assert.deepEqual(media(f.disk[0].extra), []);
});

test('C. Retries stop after three attempts and replay on the next visit', async () => {
    const f = fixture();
    await f.generate();
    f.skipAll = true;
    await f.remove({ server: true });
    const writes = f.writes.length;
    for (let i = 0; i < 3; i++) await f.advance();
    assert.equal(f.writes.length, writes + 3);
    assert.equal(f.timers.size, 0);
    assert.ok(f.storage.size);
    f.skipAll = false;
    await f.reload();
    assert.equal(f.storage.size, 0);
    assert.deepEqual(media(f.disk[0].extra), []);
});

for (const [reason, switchTarget] of [
    ['chat', ctx => { ctx.chatId = 'another'; }],
    ['character', ctx => { ctx.characters[0].avatar = 'other.png'; }],
    ['UID', ctx => { ctx.chat[0].extra.storyDirector.messageUid = 'other'; }],
    ['swipe', ctx => { ctx.chat[0].swipe_id = 2; }],
    ['renumbered swipe', ctx => {
        const message = ctx.chat[0];
        message.swipes.shift();
        message.swipe_info.shift();
        message.swipe_id = 0;
    }],
    ['swipe snapshot', ctx => { active(ctx.chat[0]).storyDirector.messageUid = 'other'; }],
    ['group with identical chat and avatar IDs', ctx => { ctx.groupId = 'group'; }],
    ['ambiguous copy', ctx => { ctx.chat.push(copy(ctx.chat[0])); }],
]) {
    test('C. Retry and ACK wait for the original target after a change to ' + reason, async () => {
        const f = fixture();
        f.dropAck = true;
        await f.generate();
        f.paused = true;
        await f.remove({ server: true });
        f.paused = false;
        f.dropAck = false;
        assert.ok(f.storage.size);
        const writes = f.writes.length;
        f.ctx.chat = copy(f.disk);
        switchTarget(f.ctx);
        const other = copy(f.ctx.chat);
        await f.advance();
        await f.emit('CHAT_CHANGED');
        assert.deepEqual(f.ctx.chat, other);
        assert.equal(f.writes.length, writes);
        assert.deepEqual(f.acks, []);
        assert.ok(f.storage.size);
        f.ctx.chatId = chatId;
        f.ctx.groupId = null;
        f.ctx.characters[0].avatar = 'bot.png';
        f.ctx.chat = copy(f.disk);
        await f.emit('CHAT_CHANGED');
        assert.deepEqual(media(f.disk[0].extra), []);
        assert.equal(f.storage.size, 0);
        assert.deepEqual(f.acks, ['sdj-1']);
        assert.ok(f.writes.every(id => id === chatId));
    });
}

test('C. Two quick removals of different URLs share one verified save on retry', async () => {
    const f = fixture();
    f.message.extra.media = [unrelated];
    f.disk = copy(f.ctx.chat);
    await f.generate();
    await f.generate();
    const [, first, second] = media(f.message.extra);
    f.paused = true;
    f.message.extra.media.splice(2, 1);
    await f.ctx.eventSource.emit('MEDIA_ATTACHMENT_DELETED', second);
    f.message.extra.media.splice(1, 1);
    await f.ctx.eventSource.emit('MEDIA_ATTACHMENT_DELETED', first);
    await settle();
    f.paused = false;
    const writes = f.writes.length;
    await f.advance();
    assert.equal(f.writes.length, writes + 1);
    assert.equal(f.storage.size, 0);
    for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
        assert.deepEqual(media(extra), [unrelated.url]);
        assert.deepEqual(extra.storyDirector.dismissedUrls, [second, first]);
        assert.equal(extra.storyDirector.comicId, undefined);
    }
});

test('B. Missing attachment metadata on disk is repaired before ACK', async () => {
    const f = fixture();
    delete f.app.api.patchChat;
    const save = f.ctx.saveChat;
    f.ctx.saveChat = async () => {
        await save();
        if (f.saves === 2) {
            for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
                delete extra.storyDirector.attachedUrls;
                delete extra.storyDirector.comics;
            }
        }
    };
    await f.generate();
    const [url] = media(f.disk[0].extra);
    assert.equal(f.attempts, 0);
    await f.reload();
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.equal(f.renders, 1);
    for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
        assert.deepEqual(extra.storyDirector.attachedUrls, [url]);
        assert.equal(extra.storyDirector.comics[0].stripUrl, url);
    }
});

test('C. A skipped native save recovers without reloading or repeating ACK', async () => {
    const f = fixture({ group: true });
    f.dropAck = true;
    await f.generate();
    f.skipSave = f.saves + 1;
    await f.remove({ server: true });
    assert.ok(f.storage.size);
    assert.equal(media(f.disk[0].extra).length, 1);
    f.dropAck = false;
    await f.advance();
    assert.deepEqual(media(f.disk[0].extra), []);
    assert.deepEqual(media(active(f.disk[0])), []);
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.equal(f.storage.size, 0);
    await f.reload();
    assert.deepEqual(f.acks, ['sdj-1']);
});

test('A. An orphaned comic ID cannot open the studio or request a reroll', async () => {
    const f = fixture();
    binding.createBinding(f.ctx, 0);
    f.message.extra.storyDirector.comicId = 'sdc-missing';
    f.app.renderRows();
    assert.equal(f.tools, false);
    assert.equal(f.message.extra.storyDirector.comicId, undefined);
    await f.app.choosePanel(row);
    f.app.paint(row, 3);
    await settle();
    assert.ok(!f.requests.includes('comic'));
    assert.equal(f.submissions.length, 0);
});

test('B. Disabled gallery changes only back up the removal and check the native save', async () => {
    const f = fixture();
    await f.generate();
    const [url] = media(f.message.extra);
    f.app.change('enabled', false);
    const requests = f.requests.length;
    const counts = () => [f.writes.length, f.renders, f.decorations];
    const before = counts();
    f.message.extra.media.splice(0, 1);
    f.mutate([{ target: { matches: () => true, closest: () => row }, removedNodes: [{}] }]);
    await settle();
    assert.deepEqual(counts(), before);
    assert.deepEqual(f.requests.slice(requests).sort(), ['dismiss', 'savedChat']);
    assert.equal(f.dismissals[0].url, url);
    assert.deepEqual(active(f.message).storyDirector.dismissedUrls, [url]);
    assert.deepEqual(media(active(f.message)), []);
    assert.ok(f.storage.size);
    f.app.change('enabled', true);
    await settle();
    assert.equal(f.storage.size, 0);
    assert.deepEqual(media(active(f.disk[0])), []);
});

test('C. Unavailable tab storage retains bounded retry and chat return within the page', async () => {
    const f = fixture();
    Object.defineProperty(f.app, 'sessionStorage', { get() { throw new Error('unavailable'); } });
    await f.generate();
    f.paused = true;
    await f.remove({ server: true });
    for (const delay of [1000, 3000, 10000]) assert.equal(await f.advance(), delay);
    assert.equal(f.timers.size, 0);
    assert.equal(media(f.disk[0].extra).length, 1);
    f.paused = false;
    f.ctx.chat = copy(f.disk);
    await f.emit('CHAT_CHANGED');
    assert.deepEqual(media(f.disk[0].extra), []);
    assert.deepEqual(media(active(f.disk[0])), []);
});

test('C. Late pending results cannot repeat a verified deletion or its ACK', async () => {
    const f = fixture();
    f.dropAck = true;
    await f.generate();
    f.paused = true;
    await f.remove({ server: true });
    f.paused = false;
    f.dropAck = false;
    f.ctx.chat = copy(f.disk);
    const pending = f.app.api.pending;
    let release;
    f.app.api.pending = async (...args) => {
        const result = await pending(...args);
        if (release) return result;
        return new Promise(resolve => { release = () => resolve(result); });
    };
    await f.emit('CHAT_CHANGED');
    assert.deepEqual(f.acks, ['sdj-1']);
    const writes = f.writes.length;
    release();
    await settle();
    assert.equal(f.writes.length, writes);
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.equal(f.storage.size, 0);
});

async function requestedComic(f) {
    const before = f.selected.length;
    await f.app.choosePanel(row);
    return f.selected[before] ?? null;
}

async function pausedRemoval(options = {}) {
    const f = fixture({ single: true, ...options });
    f.dropAck = true;
    await f.generate();
    f.paused = true;
    await f.remove({ server: true });
    f.paused = f.dropAck = false;
    return f;
}

for (const event of ['APP_READY', 'CHAT_CHANGED', 'MESSAGE_SWIPED', 'enable']) {
    test('Fresh group session loads dismissals before pending jobs on ' + event, async () => {
        const f = await pausedRemoval({ group: true });
        f.reloadDisabled = event === 'enable';
        f.fresh();
        assert.equal(f.storage.size, 0);
        assert.equal(f.dismissals[0].binding.groupId, 'group');
        const before = f.requests.length;
        if (event === 'enable') f.app.change('enabled', true);
        else await f.emit(event);
        await settle();
        const calls = f.requests.slice(before);
        assert.ok(calls.includes('dismissals') && calls.indexOf('dismissals') < calls.indexOf('pending'));
        assert.deepEqual(media(f.disk[0].extra), []);
        assert.deepEqual(media(active(f.disk[0])), []);
        assert.deepEqual(f.disk[0].swipe_info[0].extra, { other: 1 });
        assert.deepEqual(f.dismissals, []);
        assert.deepEqual(f.acks, ['sdj-1']);
    });
}

test('A fresh session cannot apply a dismissal to a different group or stale swipe', async () => {
    const f = await pausedRemoval();
    f.fresh();
    const before = copy(f.disk);
    f.ctx.groupId = 'group';
    await f.emit('CHAT_CHANGED');
    assert.deepEqual(f.ctx.chat, before);
    f.ctx.groupId = null;
    f.select(0);
    await f.emit('MESSAGE_SWIPED');
    assert.deepEqual(f.message.extra, { other: 1 });
    assert.deepEqual(f.disk, before);
    assert.deepEqual(f.acks, []);
    assert.deepEqual(f.dismissalAcks, []);
    f.select(1);
    f.staleSwipe = true;
    await f.emit('MESSAGE_SWIPED');
    assert.deepEqual(media(f.message.extra), []);
    assert.equal(media(active(f.disk[0])).length, 1);
    assert.deepEqual(f.acks, []);
    assert.deepEqual(f.dismissalAcks, []);
    f.staleSwipe = false;
    await f.advance();
    assert.deepEqual(media(active(f.disk[0])), []);
    assert.deepEqual(f.dismissals, []);
    assert.deepEqual(f.acks, ['sdj-1']);
});

test('The studio and pending jobs wait for a delayed dismissal read, even without optional IDs', async () => {
    const f = await pausedRemoval();
    f.fresh();
    delete f.dismissals[0].jobIds;
    delete f.dismissals[0].comicId;
    const read = Promise.withResolvers();
    f.app.api.dismissals = () => read.promise;
    const before = f.requests.length;
    await f.emit('APP_READY');
    const selected = requestedComic(f);
    await settle();
    assert.ok(!f.requests.slice(before).includes('pending'));
    assert.deepEqual(f.selected, []);
    read.resolve({ dismissals: copy(f.dismissals) });
    assert.equal(await selected, null);
    await settle();
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.deepEqual(f.dismissals, []);
    assert.deepEqual(media(f.disk[0].extra), []);
});

test('A stale dismissal response cannot edit a replacement chat or acknowledge its jobs', async () => {
    const f = await pausedRemoval();
    f.fresh();
    const read = Promise.withResolvers();
    const api = f.app.api;
    const normal = api.dismissals;
    api.dismissals = () => read.promise;
    await f.emit('APP_READY');
    const selection = requestedComic(f);
    api.dismissals = normal;
    f.ctx.chatId = 'another';
    f.ctx.chat = copy(f.disk);
    await f.emit('CHAT_CHANGED');
    read.resolve({ dismissals: copy(f.dismissals) });
    assert.equal(await selection, null);
    await settle();
    assert.deepEqual(f.ctx.chat, f.disk);
    assert.deepEqual(f.acks, []);
    assert.deepEqual(f.dismissalAcks, []);
    f.ctx.chatId = chatId;
    await f.emit('CHAT_CHANGED');
    assert.deepEqual(media(f.disk[0].extra), []);
    assert.deepEqual(f.acks, ['sdj-1']);
});

test('A temporary dismissal outage delays delivery and retries the read before job recovery', async () => {
    const f = await pausedRemoval();
    f.fresh();
    const normal = f.app.api.dismissals;
    f.app.api.dismissals = async () => { throw new ApiError('暂时不可用', null, 503); };
    await f.emit('APP_READY');
    assert.equal(await requestedComic(f), null);
    assert.deepEqual(f.acks, []);
    f.app.api.dismissals = normal;
    await f.advance();
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.deepEqual(f.dismissals, []);
    assert.deepEqual(media(f.disk[0].extra), []);
});

test('A lost dismissal ACK retries only after another disk read and never repeats the job ACK', async () => {
    const f = await pausedRemoval();
    f.fresh();
    const ack = f.app.api.ackDismissal;
    f.app.api.ackDismissal = async () => { throw new Error('offline'); };
    await f.emit('APP_READY');
    const writes = f.writes.length;
    assert.deepEqual(media(f.disk[0].extra), []);
    assert.ok(f.storage.size && f.dismissals.length);
    assert.deepEqual(f.acks, ['sdj-1']);
    f.app.api.ackDismissal = ack;
    await f.advance();
    assert.equal(f.writes.length, writes);
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.deepEqual(f.dismissals, []);
    assert.equal(f.storage.size, 0);
});

test('A delayed dismissal POST cannot land after its ACK', async () => {
    const f = fixture();
    await f.generate();
    const pending = Promise.withResolvers();
    const post = f.app.api.dismiss;
    f.app.api.dismiss = async entry => { await pending.promise; return post(entry); };
    await f.remove({ server: true });
    assert.deepEqual(f.dismissalAcks, []);
    assert.ok(f.storage.size);
    pending.resolve();
    await settle();
    assert.deepEqual(f.dismissals, []);
    assert.equal(f.dismissalAcks.length, 1);
    assert.equal(f.storage.size, 0);
});

test('Old servers and missing methods preserve tab recovery with a single warning across failed saves', async () => {
    for (const legacyServer of [true, false]) {
        const f = fixture({ legacyServer });
        if (!legacyServer) f.app.api.dismiss = async () => { throw new ApiError('旧版本', null, 404); };
        await f.generate();
        f.paused = true;
        await f.remove({ server: true });
        for (let i = 0; i < 3; i++) await f.advance();
        assert.deepEqual(f.dismissals, []);
        assert.ok(f.storage.size);
        assert.equal(f.warnings.length, 1);
        f.paused = false;
        await f.reload();
        assert.deepEqual(media(f.disk[0].extra), []);
        assert.equal(f.storage.size, 0);
    }
});

test('A disabled passive deletion of a video survives a fresh session without changing the source comic', async () => {
    const f = fixture();
    await f.generate();
    const [strip] = media(f.message.extra);
    f.dropAck = true;
    await f.generate({ video: { comicId: 'sdc-1' } });
    f.app.change('enabled', false);
    f.paused = true;
    await f.remove({ index: 1 });
    assert.equal(f.dismissals[0].url, '/user/files/story-director/sdv-test.mp4');
    assert.equal(f.warnings.length, 1);
    f.dropAck = f.paused = false;
    f.fresh();
    await f.emit('APP_READY');
    for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
        assert.deepEqual(media(extra), [strip]);
        assert.equal(extra.storyDirector.videoUrl, undefined);
    }
    assert.equal(await requestedComic(f), 'sdc-1');
    assert.deepEqual(f.acks, ['sdj-1', 'sdj-video']);
    assert.deepEqual(f.dismissals, []);
});

for (const mode of ['same', 'new', 'retry', 'normal']) {
    for (const noSwipe of [false, true]) for (const off of [false, true]) for (const drop of [false, true]) {
        test(`R3. ${mode} noSwipe=${noSwipe} off=${off} drop=${drop}`, async () => {
            const f = fixture({ single: true });
            if (noSwipe) removeSwipes(f.message);
            f.disk = copy(f.ctx.chat);
            f.dropAck = drop;
            await f.generate();
            const [url] = media(f.message.extra);
            if (off) f.app.change('enabled', false);
            f.paused = mode !== 'normal';
            await f.remove({ server: true });
            assert.deepEqual(f.deleted, [url]);
            assert.equal(media(f.disk[0].extra).includes(url), f.paused);
            const pending = copy(f.dismissals);
            const warnings = [...f.warnings];
            f.paused = f.dropAck = false;
            if (mode === 'retry') {
                if (off) f.app.change('enabled', true);
                await settle();
                for (let i = 0; i < 5 && f.timers.size && f.storage.size; i++) await f.advance();
                assert.deepEqual(media(f.disk[0].extra), []);
            }
            if (mode !== 'same') f.storage = new Map();
            f.reloadDisabled = off;
            await f.reload();
            if (off) { f.app.change('enabled', true); await settle(); }
            assert.deepEqual({ stale: media(f.message.extra).includes(url), wrongSelection: await requestedComic(f) },
                { stale: false, wrongSelection: null });
            for (const extra of [f.message.extra, f.disk[0].extra, ...(noSwipe ? [] : [active(f.message), active(f.disk[0])])]) {
                assert.deepEqual(media(extra), []);
                assert.deepEqual(extra.storyDirector.dismissedUrls, [url]);
                assert.equal(extra.storyDirector.comicId, undefined);
            }
            if (mode !== 'normal') {
                assert.deepEqual(pending, [{
                    binding: { chatId, characterAvatar: 'bot.png', messageUid: 'fixture-uid', swipeId: noSwipe ? 0 : 1 },
                    url, jobIds: ['sdj-1'], comicId: 'sdc-1',
                }]);
                assert.equal(warnings.length, 1);
                assert.match(warnings[0], /删除.*保存/);
                assert.equal(f.dismissalAcks.length, 1);
            } else assert.deepEqual(warnings, []);
            assert.deepEqual(f.acks, ['sdj-1']);
            assert.deepEqual(f.dismissals, []);
            assert.equal(f.storage.size, 0);
        });
    }
}

async function gallery(order, legacy) {
    const f = fixture({ single: true });
    const target = binding.createBinding(f.ctx, 0);
    for (const i of order) {
        const comicId = 'sdc-' + i;
        const stripUrl = '/user/images/story-director/' + comicId + '/panel-1.png';
        binding.attachResult(f.ctx, { kind: 'comic', state: 'completed', jobId: 'sdj-' + i,
            binding: target, startedAt: i, result: { comicId, stripUrl, layout: 'single' } });
    }
    if (legacy) delete f.message.extra.storyDirector.comics;
    f.app.syncMesToSwipe(0);
    await f.ctx.saveChat();
    await f.reload();
    await f.remove({ index: order.length - 1, server: true });
    await f.reload();
    return f;
}

for (const order of [[1, 2], [2, 1, 3], [1, 2, 3]]) for (const legacy of [false, true]) {
    test(`R3. order=${order} legacy=${legacy}`, async () => {
        const f = await gallery(order, legacy);
        const expected = order.length === 2 ? 'sdc-1' : legacy ? null : 'sdc-2';
        assert.equal(await requestedComic(f), expected);
        assert.equal(f.tools, true);
        assert.equal(f.message.extra.storyDirector.comicId, expected ?? undefined);
        if (!expected) {
            assert.equal(f.picker.open, true);
            assert.deepEqual(f.picker.comics.map(c => c.comicId).sort(), ['sdc-1', 'sdc-2']);
            f.picker.choose(f.picker.comics.find(c => c.comicId === 'sdc-2'));
            await settle();
            assert.deepEqual(f.selected, ['sdc-2']);
            assert.equal(active(f.message).storyDirector.comicId, 'sdc-2');
        }
    });
}

for (const swipes of [false, true]) for (const hasUrls of [false, true]) {
    test(`R3. last swipes=${swipes} hasUrls=${hasUrls}`, async () => {
        const f = fixture({ single: true });
        if (!swipes) removeSwipes(f.message);
        f.disk = copy(f.ctx.chat);
        for (let n = 0; n < 3; n++) await f.generate();
        const info = f.message.extra.storyDirector;
        delete info.comics;
        if (!hasUrls) delete info.attachedUrls;
        f.app.syncMesToSwipe(0);
        await f.ctx.saveChat();
        await f.reload();
        await f.remove({ index: 2, server: true });
        await f.reload();
        assert.equal(f.message.extra.storyDirector.comicId, undefined);
        await f.remove({ index: 1, server: true });
        await f.reload();
        assert.equal(media(f.message.extra).length, 1);
        assert.equal(await requestedComic(f), 'sdc-1');
        assert.equal(f.tools, true);
        for (const extra of [f.disk[0].extra, ...(swipes ? [active(f.disk[0])] : [])]) {
            assert.equal(extra.storyDirector.comicId, 'sdc-1');
            assert.equal(extra.storyDirector.stripUrl, media(extra)[0]);
            assert.equal(extra.storyDirector.layout, 'single');
        }
    });
}

test('Both rendering and direct studio entry recover a unique undismissed main image from a blank selection', async () => {
    for (const render of [false, true]) {
        const f = fixture();
        binding.createBinding(f.ctx, 0);
        const extra = f.message.extra;
        const strip = '/user/images/story-director/sdc-survivor/strip.png';
        const gone = '/user/images/story-director/sdc-gone/panel-1.png';
        Object.assign(extra.storyDirector, { comicId: null, dismissedUrls: [gone] });
        extra.media = [gone, strip, strip, '/user/images/story-director/sdc-detail/panel-2.png',
            '/user/files/story-director/sdv-clip.mp4'].map(url => ({ url }));
        await f.ctx.saveChat();
        if (render) {
            f.app.renderRows();
            assert.equal(f.tools, true);
            assert.equal(extra.storyDirector.comicId, 'sdc-survivor');
        }
        assert.equal(await requestedComic(f), 'sdc-survivor');
        assert.equal(extra.storyDirector.layout, '3panel');
        assert.equal(active(f.message).storyDirector.stripUrl, strip);
    }
});

test('An already ambiguous gallery without history can lose a second image while saving is paused', async () => {
    const f = fixture();
    removeSwipes(f.message);
    binding.createBinding(f.ctx, 0);
    const first = '/user/images/story-director/sdc-1/panel-1.png';
    const second = '/user/images/story-director/sdc-2/strip.png';
    f.message.extra.media = [{ url: first }, { url: second }];
    await f.ctx.saveChat();
    await f.reload();
    assert.equal(f.message.extra.storyDirector.comicId, undefined);
    f.paused = true;
    await f.remove({ index: 1, server: true });
    assert.equal(f.dismissals[0].url, second);
    f.fresh();
    f.paused = false;
    await f.emit('APP_READY');
    assert.deepEqual(media(f.disk[0].extra), [first]);
    assert.equal(await requestedComic(f), 'sdc-1');
    assert.deepEqual(f.dismissals, []);
});

test('A picker cannot fetch a removed image or select a comic on another swipe', async () => {
    for (const swipe of [true, false]) {
        const f = await gallery([2, 1, 3], true);
        assert.equal(await requestedComic(f), null);
        const choice = f.picker.comics[0];
        if (swipe) f.select(0);
        else f.message.extra.media.shift();
        const before = copy(f.message);
        f.picker.choose(choice);
        await settle();
        assert.deepEqual(f.message, before);
        assert.deepEqual(f.selected, []);
    }
});

// Two independent pages share only the persisted chat and server dismissals.
async function twoWindowsR4() {
    const a = fixture({ single: true });
    await a.generate();
    await settle();
    const b = fixture({ single: true });
    for (const field of ['disk', 'dismissals']) {
        Object.defineProperty(b, field, {
            get: () => a[field],
            set: value => { a[field] = value; },
            configurable: true,
        });
    }
    await b.reload();
    await settle();
    assert.notEqual(a.storage, b.storage);
    assert.notEqual(a.ctx.chat, b.ctx.chat);
    assert.equal(media(b.message.extra).length, 1);
    return { a, b };
}

async function reviseR4(f, edit) {
    if (edit) {
        f.message.mes = 'R4-new';
        f.message.swipes[f.message.swipe_id] = 'R4-new';
    } else f.ctx.chat.push({ is_user: true, mes: 'R4-new', extra: {} });
    await f.ctx.saveChat();
    await settle();
    assert.equal(f.disk.at(-1).mes, 'R4-new');
}

for (const edit of [false, true]) {
    for (const mode of ['fresh', 'no-delete', 'online', 'swiped', 'retry', 'late-ack']) {
        test('R4 preserve newer save ' + mode + ' edit=' + edit, async () => {
            const { a, b } = await twoWindowsR4();
            const [url] = media(b.message.extra);
            let release;
            if (mode === 'retry') {
                a.paused = true;
                await a.remove({ server: true });
                await settle();
                await reviseR4(b, edit);
            } else {
                await reviseR4(a, edit);
                if (mode === 'late-ack') {
                    const ack = a.app.api.ackDismissal;
                    a.app.api.ackDismissal = async (...args) => {
                        await new Promise(resolve => { release = resolve; });
                        return ack(...args);
                    };
                }
                if (mode !== 'no-delete') {
                    a.paused = mode !== 'late-ack';
                    await a.remove({ server: true });
                    await settle();
                }
            }
            const lastBefore = a.disk.at(-1).mes;
            assert.equal(lastBefore, 'R4-new');
            if (mode !== 'no-delete') assert.equal(a.dismissals.length, 1);
            if (mode === 'fresh') await b.reload();
            else if (mode === 'retry') {
                a.paused = false;
                await a.advance();
            } else if (mode === 'swiped') await b.emit('MESSAGE_SWIPED', 0);
            else await b.online();
            await settle();
            release?.();
            await settle();
            assert.equal(a.disk.at(-1).mes, lastBefore, 'a newer save was overwritten');
            const clean = mode === 'fresh' || mode === 'late-ack';
            assert.deepEqual(media(a.disk[0].extra), clean ? [] : [url]);
            assert.deepEqual(media(active(a.disk[0])), clean ? [] : [url]);
            assert.equal(a.dismissals.length, clean || mode === 'no-delete' ? 0 : 1);
            if (clean) {
                assertHiddenR4(b, url);
                assert.equal(b.writes.length, mode === 'fresh' ? 1 : 0);
                assert.equal(b.dismissalAcks.length, 1);
                assert.equal(b.storage.size, 0);
            }
        });
    }
}

test('R4 wait on a failed dismissal read before choosing an image', async () => {
    const { a, b } = await twoWindowsR4();
    a.paused = true;
    await a.remove({ server: true });
    await settle();
    assert.equal(a.dismissals.length, 1);
    b.app.api.dismissals = async () => { throw new ApiError('temporary', undefined, 503); };
    await b.online();
    await settle();
    let requested;
    b.app.api.comic = async comicId => { requested = comicId; return { comicId }; };
    await b.app.choosePanel(row);
    await settle();
    assert.equal(requested, undefined, 'unverified deleted image was requested');
});

function assertHiddenR4(f, url) {
    for (const extra of [f.message.extra, active(f.message)]) {
        assert.ok(!media(extra).includes(url));
        assert.ok(extra.storyDirector.dismissedUrls.includes(url));
        assert.notEqual(extra.storyDirector.stripUrl, url);
    }
}

for (const edit of [false, true]) {
    test('R4 conflict then reload edit=' + edit, async () => {
        const { a, b } = await twoWindowsR4();
        const [url] = media(b.message.extra);
        await reviseR4(a, edit);
        a.paused = true;
        await a.remove({ server: true });
        const before = copy(a.disk);
        await b.online();
        await b.online();
        assert.equal(b.writes.length, 0);
        assert.deepEqual(a.disk, before);
        assertHiddenR4(b, url);
        assert.equal(b.tools, false);
        assert.equal(b.warnings.length, 1);
        assert.match(b.warnings[0], /刷新/);
        assert.equal(b.timers.size, 0);
        assert.equal(b.dismissalAcks.length, 0);
        assert.equal(a.dismissals.length, 1);
        assert.ok(b.storage.size);
        await b.reload();
        assert.equal(b.writes.length, 1);
        assert.equal(a.disk.at(-1).mes, 'R4-new');
        assert.deepEqual(media(a.disk[0].extra), []);
        assert.deepEqual(media(active(a.disk[0])), []);
        assertHiddenR4(b, url);
        assert.equal(b.dismissalAcks.length, 1);
        assert.equal(a.dismissals.length, 0);
        assert.equal(b.storage.size, 0);
    });
}

for (const [field, revise] of [
    ['media', m => m.extra.media.push(unrelated)],
    ['active swipe media', m => active(m).media.push(unrelated)],
    ['active swipe metadata', m => { active(m).storyDirector.note = 'kept'; }],
    ['sibling swipe', m => { m.swipe_info[0].extra.other++; }],
    ['swipes', m => { m.swipes[0] = 'R4-new'; }],
    ['swipe_id', m => { m.swipe_id = 0; }],
    ['send_date', m => { m.send_date = 123; }],
    ['name', m => { m.name = 'Guide'; }],
    ['is_user', m => { m.is_user = true; }],
    ['extra', m => { m.extra.unrelated = 'R4-new'; }],
    ['storyDirector', m => { m.extra.storyDirector.lastStartedAt++; }],
    ['another message', (_, other) => { other.extra.note = 'R4-new'; }],
]) {
    test('R4 preserve ' + field + ' on conflict', async () => {
        const { a, b } = await twoWindowsR4();
        await reviseR4(a, false);
        await b.reload();
        const [url] = media(b.message.extra);
        a.paused = true;
        await a.remove({ server: true });
        revise(...a.disk);
        const before = copy(a.disk);
        await b.online();
        assert.equal(b.writes.length, 0);
        assert.deepEqual(a.disk, before);
        assert.equal(a.dismissals.length, 1);
        assert.equal(b.dismissalAcks.length, 0);
        assertHiddenR4(b, url);
        assert.equal(b.timers.size, 0);
        assert.match(b.warnings[0], /刷新/);
    });
}

test('R4 preserve another device’s new comic and unrelated media through reload', async () => {
    const { a, b } = await twoWindowsR4();
    a.message.extra.media.push(unrelated);
    await a.ctx.saveChat();
    await a.generate();
    const [gone, , kept] = media(a.message.extra);
    const before = copy(a.disk);
    a.paused = true;
    await a.remove({ server: true });
    await b.online();
    assert.deepEqual(a.disk, before);
    assert.equal(b.writes.length, 0);
    assert.equal(a.dismissals.length, 1);
    assertHiddenR4(b, gone);
    await b.reload();
    for (const extra of [a.disk[0].extra, active(a.disk[0])]) {
        assert.deepEqual(media(extra), [unrelated.url, kept]);
        assert.equal(extra.storyDirector.comicId, 'sdc-2');
    }
    assert.equal(a.dismissals.length, 0);
    assert.equal(b.storage.size, 0);
});

test('R4 retry checks disk before saving and stops on conflict', async () => {
    const { a, b } = await twoWindowsR4();
    a.paused = true;
    await a.remove({ server: true });
    await reviseR4(b, false);
    const before = copy(a.disk);
    const writes = a.writes.length;
    a.paused = false;
    await a.advance();
    assert.equal(a.writes.length, writes);
    assert.deepEqual(a.disk, before);
    assert.equal(a.dismissals.length, 1);
    assert.equal(a.timers.size, 0);
    assert.match(a.warnings.at(-1), /刷新/);
});

test('R4 clean disk without dismissal metadata needs only ACK', async () => {
    const { a, b } = await twoWindowsR4();
    const [url] = media(a.message.extra);
    a.paused = true;
    await a.remove({ server: true });
    for (const extra of [a.disk[0].extra, active(a.disk[0])]) extra.media = [];
    const before = copy(a.disk);
    await b.online();
    assert.equal(b.writes.length, 0);
    assert.deepEqual(a.disk, before);
    assertHiddenR4(b, url);
    assert.equal(b.tools, false);
    assert.equal(b.dismissalAcks.length, 1);
    assert.equal(a.dismissals.length, 0);
    assert.equal(b.storage.size, 0);
    assert.equal(b.timers.size, 0);
});

test('R4 a failed disk read cannot authorize a replay', async () => {
    const { a, b } = await twoWindowsR4();
    a.paused = true;
    await a.remove({ server: true });
    const normal = b.app.api.savedChat;
    b.app.api.savedChat = async () => { throw new ApiError('temporary', null, 503); };
    await b.online();
    assert.equal(b.writes.length, 0);
    assert.equal(a.dismissals.length, 1);
    b.app.api.savedChat = normal;
    await b.advance();
    assert.equal(b.writes.length, 1);
    assert.equal(a.dismissals.length, 0);
});

test('R4 a chat change during disk read cancels the replay', async () => {
    const { a, b } = await twoWindowsR4();
    a.paused = true;
    await a.remove({ server: true });
    const before = copy(a.disk);
    const read = Promise.withResolvers();
    b.app.api.savedChat = () => read.promise;
    await b.online();
    b.ctx.chatId = 'another';
    b.ctx.chat = [];
    await b.emit('CHAT_CHANGED');
    read.resolve(before);
    await settle();
    assert.equal(b.writes.length, 0);
    assert.deepEqual(a.disk, before);
    assert.equal(a.dismissals.length, 1);
});

test('R4 a chat header is separate from the saved messages', async () => {
    const { a, b } = await twoWindowsR4();
    a.paused = true;
    await a.remove({ server: true });
    b.app.api.savedChat = async () => [{ chat_metadata: {} }, ...copy(b.disk)];
    await b.online();
    assert.equal(b.writes.length, 1);
    assert.deepEqual(media(b.disk[0].extra), []);
    assert.equal(a.dismissals.length, 0);
});

for (const action of ['online', 'choosePanel', 'reroll', 'video']) {
    test('R4 post-ACK stale source blocked on ' + action, async () => {
        const { a, b } = await twoWindowsR4();
        const [url] = media(b.message.extra);
        await a.remove({ server: true });
        assert.equal(a.dismissals.length, 0);
        assert.equal(a.dismissalAcks.length, 1);
        const before = copy(a.disk);
        if (action === 'online') {
            await b.online();
            assertHiddenR4(b, url);
            await b.app.choosePanel(row);
        } else if (action === 'choosePanel') await b.app.choosePanel(row);
        else if (action === 'reroll') b.app.paint(row, 1);
        else await b.generate({ video: { comicId: 'sdc-1' } });
        await settle();
        assert.deepEqual(b.selected, []);
        assert.equal(b.submissions.length, 0);
        assert.ok(!b.requests.includes('submitVideo'));
        assert.equal(b.writes.length, 0);
        assert.deepEqual(a.disk, before);
        assertHiddenR4(b, url);
        assert.equal(b.tools, false);
        assert.match(b.warnings[0], /刷新/);
        assert.equal(b.storage.size, 0);
        assert.equal(a.dismissals.length, 0);
    });
}

for (const status of [404, 405, 503]) {
    test('R4 picker, reroll and video after dismissal HTTP ' + status, async () => {
        const f = await gallery([2, 1, 3], true);
        await f.app.choosePanel(row);
        const picker = f.picker;
        assert.equal(picker.open, true);
        const normal = f.app.api.dismissals;
        f.app.api.dismissals = async () => { throw new ApiError('unavailable', null, status); };
        await f.online();
        assert.equal(picker.open, status !== 503);
        picker.choose(picker.comics[0]);
        await settle();
        assert.deepEqual(f.selected, status === 503 ? [] : ['sdc-2']);
        if (status === 503) {
            f.app.api.dismissals = normal;
            await f.advance();
            await f.app.choosePanel(row);
            assert.equal(f.picker.open, true);
            assert.notEqual(f.picker, picker);
        }

        const { b } = await twoWindowsR4();
        b.app.api.dismissals = async () => { throw new ApiError('unavailable', null, status); };
        await b.online();
        await b.generate({ video: { comicId: 'sdc-1' } });
        b.app.paint(row, 1);
        await settle();
        assert.equal(b.requests.includes('submitVideo'), status !== 503);
        assert.equal(b.requests.includes('submitComic'), status !== 503);
        assert.equal(b.requests.includes('comic'), status !== 503);
        if (status === 503) assert.equal(b.writes.length, 0);
    });
}

test('R4 local retry after another tab already removed and acknowledged the image', async () => {
    const { a, b } = await twoWindowsR4();
    a.paused = true;
    await a.remove({ server: true });
    await b.online();
    assert.equal(a.dismissals.length, 0);
    await reviseR4(b, false);
    const before = copy(a.disk);
    const writes = a.writes.length;
    a.paused = false;
    await a.advance();
    assert.deepEqual(a.disk, before);
    assert.equal(a.writes.length, writes);
    assert.equal(a.storage.size, 0);
    assert.equal(a.timers.size, 0);
});

test('R4 job recovery cannot bypass a pending disk check or a conflict', async () => {
    const { a, b } = await twoWindowsR4();
    const target = binding.mediaBinding(b.ctx, b.message);
    await reviseR4(a, true);
    a.paused = true;
    await a.remove({ server: true });
    const before = copy(a.disk);
    const read = Promise.withResolvers();
    b.app.api.savedChat = () => read.promise;
    b.app.api.pending = async () => ({ jobs: [{
        jobId: 'sdj-late', state: 'completed', binding: target, kind: 'comic', startedAt: 3,
        result: { comicId: 'sdc-late', stripUrl: '/user/images/story-director/sdc-late/strip.png' },
    }] });
    await b.online();
    assert.equal(b.writes.length, 0);
    read.resolve(copy(before));
    await settle();
    await b.app.recover();
    await settle();
    assert.equal(b.writes.length, 0);
    assert.deepEqual(a.disk, before);
    assert.equal(a.dismissals.length, 1);
    assert.equal(b.timers.size, 0);
});

test('R4 stale legacy picker never shows a deleted preview', async () => {
    const f = await gallery([2, 1, 3], true);
    const [gone] = media(f.message.extra);
    for (const extra of [f.disk[0].extra, active(f.disk[0])]) extra.media.shift();
    const writes = f.writes.length;
    await f.app.choosePanel(row);
    assert.equal(f.picker, undefined);
    assertHiddenR4(f, gone);
    assert.deepEqual(f.selected, []);
    assert.equal(f.writes.length, writes);
    assert.equal(await requestedComic(f), 'sdc-1');
});

test('R4 HTTP 503 closes an open studio and blocks a reroll waiting for health', async () => {
    const { b } = await twoWindowsR4();
    await b.app.choosePanel(row);
    assert.ok(b.studio.dialog.open);
    const health = Promise.withResolvers();
    b.app.api.health = async (_, kind) => kind ? health.promise : { readyForArt: true };
    b.app.paint(row, 1);
    await settle();
    b.app.api.dismissals = async () => { throw new ApiError('temporary', null, 503); };
    await b.online();
    health.resolve({ readyForArt: true });
    await settle();
    assert.equal(b.studio.dialog.open, false);
    assert.equal(b.writes.length, 0);
    assert.deepEqual(b.selected, ['sdc-1']);
    assert.deepEqual(b.submissions, []);
});

test('R4 HTTP 503 prevents a delayed comic response from opening the studio', async () => {
    const { b } = await twoWindowsR4();
    const manifest = Promise.withResolvers();
    b.app.api.comic = () => manifest.promise;
    const opening = b.app.choosePanel(row);
    await settle();
    b.app.api.dismissals = async () => { throw new ApiError('temporary', null, 503); };
    await b.online();
    manifest.resolve({ comicId: 'sdc-1' });
    await opening;
    assert.equal(b.studio, undefined);
    assert.equal(b.writes.length, 0);
});

test('R4 a surviving comic cannot trigger writes from a conflicted page', async () => {
    const { a, b } = await twoWindowsR4();
    await a.generate();
    await b.reload();
    await reviseR4(a, false);
    a.paused = true;
    await a.remove({ server: true });
    const before = copy(a.disk);
    await b.online();
    assert.equal(b.message.extra.storyDirector.comicId, 'sdc-2');
    b.app.paint(row, 1);
    await settle();
    await b.generate({ video: { comicId: 'sdc-2' } });
    assert.equal(b.writes.length, 0);
    assert.deepEqual(a.disk, before);
    assert.equal(a.dismissals.length, 1);
    assert.equal(b.warnings.length, 1);
    assert.equal(b.timers.size, 0);
});

test('R4 HTTP 503 recovery checks sources even after the other tab has acknowledged', async () => {
    const { a, b } = await twoWindowsR4();
    const [url] = media(b.message.extra);
    await a.remove({ server: true });
    const normal = b.app.api.dismissals;
    b.app.api.dismissals = async () => { throw new ApiError('temporary', null, 503); };
    await b.online();
    b.app.api.dismissals = normal;
    await b.advance();
    assertHiddenR4(b, url);
    assert.equal(b.tools, false);
    assert.equal(b.writes.length, 0);
    assert.equal(b.timers.size, 0);
});

// Round 5. Keep the host's native gallery save separate from plugin writes.
test('The patch transport scopes groups without modifying the job binding', async t => {
    const original = globalThis.SillyTavern;
    t.after(() => {
        if (original === undefined) delete globalThis.SillyTavern;
        else globalThis.SillyTavern = original;
    });
    globalThis.SillyTavern = { getContext: () => ({ getRequestHeaders: () => ({}) }) };
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        requests.push([url, init.method, JSON.parse(init.body)]);
        return Response.json({ ok: true, status: 'attached' });
    });
    const body = { op: 'attach', binding: { chatId }, jobId: 'sdj-test' };
    for (const group of [null, 0]) await browserApi.patchChat(body, undefined, group);
    assert.deepEqual(requests, [
        ['/api/plugins/story-director/chat/patch', 'POST', body],
        ['/api/plugins/story-director/chat/patch', 'POST', { ...body, binding: { chatId, groupId: '0' } }],
    ]);
    assert.deepEqual(body.binding, { chatId });
});

async function holdResult(f) {
    const gate = Promise.withResolvers();
    const fetchJob = f.app.api.job;
    f.app.api.job = async (...args) => {
        const job = await fetchJob(...args);
        await gate.promise;
        return job;
    };
    await f.generate();
    assert.equal(f.requests.at(-1), 'job');
    return async () => { gate.resolve(); await settle(); };
}

function forbidHostSave(f) {
    const calls = [];
    f.ctx.saveChat = async () => { calls.push(f.ctx.chatId); };
    return () => assert.deepEqual(calls, []);
}

for (const edit of [false, true]) {
    for (const action of ['during', 'create', 'video', 'reroll', 'reload']) {
        test('Round 5 other device ' + action + ' edit=' + edit, async () => {
            const { a, b } = await twoWindowsR4();
            b.submissions.length = 10;
            const noSave = forbidHostSave(b);
            const release = action === 'during' && await holdResult(b);
            await reviseR4(a, edit);
            if (action === 'reload') await b.reload();
            const before = copy(a.disk);
            if (release) await release();
            else if (action === 'reroll') await b.generate({ panel: 1 });
            else if (action === 'video') await b.generate({ video: { comicId: 'sdc-1' } });
            else await b.generate();
            noSave();
            assert.equal(a.disk.at(-1).mes, 'R4-new');
            if (release || action === 'reload') {
                assert.deepEqual(b.acks, ['sdj-11']);
                assert.equal(media(a.disk[0].extra).length, 2);
                assert.deepEqual(media(active(a.disk[0])), media(a.disk[0].extra));
                assert.equal(b.writes.length, 1);
            } else {
                assert.deepEqual(a.disk, before);
                assert.equal(b.writes.length, 0);
                assert.ok(!b.requests.some(name => name.startsWith('submit') || name === 'patchChat'));
                assert.match(b.warnings.at(-1), /刷新/);
            }
        });
    }
}

for (const event of ['online', 'swipe', 'fresh']) {
    test('Round 5 lost ACK stays read-only on ' + event, async () => {
        const f = fixture({ single: true });
        f.dropAck = true;
        await f.generate();
        f.disk.push({ mes: 'New', extra: {} });
        const before = copy(f.disk);
        const writes = f.writes.length;
        const requests = f.requests.length;
        f.dropAck = false;
        if (event === 'fresh') await f.reload();
        else if (event === 'online') await f.online();
        else await f.emit('MESSAGE_SWIPED', 0);
        assert.deepEqual(f.acks, ['sdj-1']);
        assert.deepEqual(f.disk, before);
        assert.equal(f.writes.length, writes);
        assert.ok(!f.requests.slice(requests).includes('patchChat'));
    });
}

for (const event of ['online', 'picker', 'reload']) {
    test('Round 5 never-saved artwork survives ' + event, async () => {
        const f = fixture({ single: true });
        const release = await holdResult(f);
        f.paused = true;
        await release();
        f.paused = false;
        const [url] = media(f.message.extra);
        assert.ok(url);
        assert.deepEqual(media(f.disk[0].extra), []);
        assert.deepEqual(f.acks, []);
        if (event === 'online') await f.online();
        if (event === 'picker') {
            assert.equal(await requestedComic(f), null);
            assert.match(f.warnings.at(-1), /尚未保存/);
            assert.deepEqual(f.acks, []);
            assert.deepEqual(media(f.message.extra), [url]);
            assert.equal(f.message.extra.storyDirector.dismissedUrls, undefined);
        }
        if (event !== 'reload') await reviseR4(f, false);
        await f.reload();
        assert.deepEqual(f.deleted, []);
        assert.deepEqual(f.dismissals, []);
        assert.deepEqual(f.acks, ['sdj-1']);
        for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
            assert.deepEqual(media(extra), [url]);
            assert.equal(extra.storyDirector.dismissedUrls, undefined);
        }
    });
}

test('Round 5 dismissal read overtaken by a newer save merges into the latest disk', async () => {
    const { a, b } = await twoWindowsR4();
    a.paused = true;
    await a.remove({ server: true });
    const read = b.app.api.savedChat;
    const gate = Promise.withResolvers();
    let captured = false;
    b.app.api.savedChat = async (...args) => {
        const snapshot = await read(...args);
        captured = true;
        await gate.promise;
        return snapshot;
    };
    const noSave = forbidHostSave(b);
    await b.online();
    assert.ok(captured);
    a.disk.push({ mes: 'New', extra: {} });
    a.disk[0].extra.media.push(unrelated);
    gate.resolve();
    await settle();
    noSave();
    assert.equal(b.writes.length, 1);
    assert.equal(a.disk.at(-1).mes, 'New');
    assert.deepEqual(media(a.disk[0].extra), [unrelated.url]);
    assert.deepEqual(media(active(a.disk[0])), []);
    assert.deepEqual(a.dismissals, []);
});

for (const stale of [false, true]) {
    test('Round 5 header-only edit stale=' + stale, async () => {
        const { a, b } = await twoWindowsR4();
        b.header = { integrity: 'same', variables: { flag: 'new', n: 1 } };
        b.ctx.chatMetadata = { variables: { n: 1, flag: stale ? 'old' : 'new' }, integrity: 'same' };
        a.paused = true;
        await a.remove({ server: true });
        const noSave = forbidHostSave(b);
        await b.online();
        noSave();
        assert.equal(b.header.variables.flag, 'new');
        assert.deepEqual(media(a.disk[0].extra), []);
        assert.deepEqual(a.dismissals, []);
        assert.equal(b.warnings.length, Number(stale));
    });
}

for (const field of ['audio', 'swipe', 'header', 'metadata']) {
    for (const phase of ['submit', 'finish']) {
        test('Concurrent ' + field + ' change during ' + phase, async () => {
            const { b } = await twoWindowsR4();
            b.submissions.length = 10;
            b.header = { variables: { n: 1 } };
            b.ctx.chatMetadata = copy(b.header);
            const noSave = forbidHostSave(b);
            const release = phase === 'finish' && await holdResult(b);
            const target = b.disk[0];
            if (field === 'audio') target.extra.media.push(unrelated);
            if (field === 'header') b.header.variables.n++;
            if (field === 'metadata') target.extra.unrelated = 'new';
            if (field === 'swipe') {
                target.swipes.push('New');
                target.swipe_info.push({ extra: { note: 1 } });
            }
            const before = copy(b.disk);
            const header = copy(b.header);
            if (release) {
                await release();
                assert.deepEqual(b.acks, ['sdj-11']);
                assert.deepEqual(b.disk[0].extra.media.slice(0, -1), before[0].extra.media);
                assert.deepEqual(b.disk[0].swipes, before[0].swipes);
                assert.deepEqual(b.disk[0].swipe_info[2], before[0].swipe_info[2]);
                assert.equal(b.disk[0].extra.unrelated, before[0].extra.unrelated);
            } else {
                await b.generate();
                assert.deepEqual(b.disk, before);
                assert.match(b.warnings.at(-1), /刷新/);
                assert.equal(b.writes.length, 0);
                assert.ok(!b.requests.includes('submitComic'));
            }
            assert.deepEqual(b.header, header);
            noSave();
        });
    }
}

for (const status of [undefined, 404, 405]) {
    test('Legacy guarded saves and conflict detection with patch status ' + status, async () => {
        const f = fixture({ legacyServer: !status });
        if (status) f.app.api.patchChat = async () => { throw new ApiError('missing', null, status); };
        f.header = { variables: { n: 1, key: 'ok' } };
        f.ctx.chatMetadata = { variables: { key: 'ok', n: 1 } };
        await f.generate();
        assert.deepEqual(f.acks, ['sdj-1']);
        assert.equal(f.writes.length, 2);
        const release = await holdResult(f);
        assert.equal(f.writes.length, 2);
        const noSave = forbidHostSave(f);
        if (status === 404) f.header.variables.n++;
        else f.disk.push({ mes: 'Changed' });
        const before = copy(f.disk);
        await release();
        noSave();
        assert.match(f.warnings.at(-1), /刷新/);
        assert.deepEqual(f.acks, ['sdj-1']);
        assert.deepEqual(f.disk, before);
    });
}

test('A missing patch route cannot authorize a fallback using a stale preflight read', async () => {
    const f = fixture();
    const noSave = forbidHostSave(f);
    f.app.api.patchChat = async () => {
        f.disk[0].mes = 'Changed';
        throw new ApiError('missing', null, 404);
    };
    await f.generate();
    noSave();
    assert.equal(f.disk[0].mes, 'Changed');
    assert.equal(f.submissions.length, 0);
    assert.match(f.warnings.at(-1), /刷新/);
});

test('Legacy dismissal refuses stale variables and acknowledges a clean disk without saving', async () => {
    const f = await pausedRemoval();
    delete f.app.api.patchChat;
    f.header = { variables: { n: 2 } };
    f.ctx.chatMetadata = { variables: { n: 1 } };
    const noSave = forbidHostSave(f);
    await f.online();
    assert.equal(f.dismissalAcks.length, 0);
    assert.equal(media(f.disk[0].extra).length, 1);
    assert.ok(f.warnings.some(text => /刷新/.test(text)));
    for (const extra of [f.disk[0].extra, active(f.disk[0])]) extra.media = [];
    await f.online();
    assert.equal(f.dismissalAcks.length, 1);
    noSave();
});

for (const status of [404, 409, 503]) {
    test('Resource error ' + status + ' cannot trigger a legacy bind', async () => {
        const f = fixture();
        f.app.api.patchChat = async () => { throw new ApiError('failed', null, status, 'chat_not_found'); };
        await f.generate();
        assert.equal(f.writes.length, 0);
        assert.equal(f.submissions.length, 0);
    });
}

for (const state of ['unknown', 'missing', 'unreadable', 'pending']) {
    test('Source with ' + state + ' persistence never becomes a deletion', async () => {
        const f = fixture();
        f.dropAck = true;
        await f.generate();
        const [url] = media(f.message.extra);
        const before = f.attempts;
        if (state === 'missing') f.disk = [];
        else if (state === 'unreadable') f.app.api.savedChat = async () => { throw new ApiError('failed', null, 404); };
        else {
            for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
                extra.media = [];
                delete extra.storyDirector.attachedUrls;
                if (state === 'unknown') extra.storyDirector = { messageUid: 'fixture-uid' };
            }
            if (state === 'unknown') f.app.api.pending = async () => ({ jobs: [] });
        }
        assert.equal(await requestedComic(f), null);
        assert.ok(f.warnings.length);
        assert.deepEqual(media(f.message.extra), [url]);
        assert.equal(f.message.extra.storyDirector.dismissedUrls, undefined);
        assert.deepEqual(f.dismissals, []);
        assert.equal(f.attempts, before);
    });
}

test('A skipped bind can retry without treating its local swipe identity as a remote edit', async () => {
    const f = fixture();
    f.skipSave = 1;
    await f.generate();
    assert.equal(f.submissions.length, 0);
    assert.equal(f.attempts, 0);
    await f.generate();
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.equal(media(active(f.disk[0])).length, 1);
});

test('A brand-new legacy chat must persist its binding before the first post', async () => {
    const f = fixture({ legacyServer: true });
    f.disk = [];
    await f.generate();
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.equal(f.writes.length, 2);
    assert.equal(f.disk[0].extra.storyDirector.messageUid, 'fixture-uid');
});

test('Selecting an old image changes only local selection before the video post', async () => {
    const f = await gallery([2, 1, 3], true);
    await f.app.choosePanel(row);
    f.picker.choose(f.picker.comics[0]);
    await settle();
    const noSave = forbidHostSave(f);
    const requests = f.requests.length;
    await f.generate({ video: { comicId: 'sdc-2' } });
    noSave();
    const trace = f.requests.slice(requests);
    assert.ok(trace.includes('submitVideo'));
    assert.ok(trace.indexOf('submitVideo') < trace.indexOf('patchChat'));
    assert.ok(media(f.disk[0].extra).some(url => url.endsWith('.mp4')));
    assert.equal(f.stale, false);
    assert.deepEqual(f.warnings, []);
});

test('A stale first binding never writes or submits when only another message changed', async () => {
    const f = fixture();
    f.disk.push({ mes: 'Additional' });
    await f.generate();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.submissions, []);
    assert.match(f.warnings.at(-1), /刷新/);
});

test('An authoritative dismissal arriving during generation prevents resurrection', async () => {
    const f = fixture();
    const release = await holdResult(f);
    const url = '/user/images/story-director/sdc-1/strip.png';
    f.dismissals.push({ binding: binding.mediaBinding(f.ctx, f.message), url });
    const before = copy(f.disk);
    await release();
    assert.deepEqual(f.disk, before);
    assert.deepEqual(media(f.message.extra), []);
    assert.deepEqual(f.acks, []);
    assert.equal(f.writes.length, 1);
});

test('A rejected patch never falls back to a whole-chat attachment save', async () => {
    const f = fixture();
    const release = await holdResult(f);
    f.app.api.patchChat = async () => { throw new ApiError('conflict', null, 409); };
    const noSave = forbidHostSave(f);
    await release();
    noSave();
    assert.deepEqual(f.acks, []);
    assert.deepEqual(media(f.disk[0].extra), []);
    assert.equal(media(f.message.extra).length, 1);
    assert.match(f.warnings.at(-1), /刷新/);
});

for (const legacyServer of [false, true]) {
    test('A swipe keeps its own attachments and metadata on delivery, legacy=' + legacyServer, async () => {
        const f = fixture({ legacyServer });
        Object.assign(active(f.message), { media: [unrelated], other: 'kept' });
        f.disk = copy(f.ctx.chat);
        await f.generate();
        assert.deepEqual(f.acks, ['sdj-1']);
        for (const message of [f.message, f.disk[0]]) {
            assert.equal(active(message).other, 'kept');
            assert.ok(media(active(message)).includes(unrelated.url));
            assert.ok(!media(message.extra).includes(unrelated.url));
            assert.deepEqual(message.swipes, ['Forest', 'Garden']);
        }
    });
}

test('An edit during manifest lookup blocks a reroll before submission', async () => {
    const { b } = await twoWindowsR4();
    b.app.api.comic = async comicId => {
        b.disk[0].mes = 'Changed';
        return { comicId, ...binding.defaults };
    };
    await b.generate({ panel: 1 });
    assert.equal(b.disk[0].mes, 'Changed');
    assert.deepEqual(b.writes, []);
    assert.deepEqual(b.submissions, []);
    assert.match(b.warnings.at(-1), /刷新/);
});

function oldHeader(f) {
    f.header = { tainted: true, variables: { count: 1 } };
    f.ctx.chatMetadata = { ...copy(f.header), integrity: 'created-on-load' };
}

test('Round 6 old header accepts a load-time ID across generations but protects variables', async () => {
    const f = fixture();
    oldHeader(f);
    const header = copy(f.header);
    await f.generate();
    await f.generate();
    assert.deepEqual(f.acks, ['sdj-1', 'sdj-2']);
    assert.deepEqual(f.header, header);
    assert.deepEqual(f.warnings, []);
    assert.equal(f.stale, false);
    f.header.variables.count++;
    const before = copy(f.disk);
    await f.generate();
    assert.equal(f.submissions.length, 2);
    assert.deepEqual(f.disk, before);
    assert.equal(f.header.variables.count, 2);
    assert.match(f.warnings.at(-1), /刷新/);
});

for (const change of ['tainted', 'existing ID', 'empty local ID', 'numeric local ID', 'missing local metadata']) {
    test('Round 6 header rejects ' + change, async () => {
        const f = fixture();
        oldHeader(f);
        if (change === 'tainted') f.header.tainted = false;
        if (change === 'existing ID') f.header.integrity = 'different';
        if (change === 'empty local ID') f.ctx.chatMetadata.integrity = '';
        if (change === 'numeric local ID') f.ctx.chatMetadata.integrity = 1;
        if (change === 'missing local metadata') delete f.ctx.chatMetadata;
        await f.generate();
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.submissions, []);
        assert.match(f.warnings.at(-1), /刷新/);
    });
}

function oldImage(f, gallery) {
    const disk = f.disk[0].extra;
    const local = f.message.extra;
    disk.image = '/flower.png';
    local.media = [{ type: 'image', url: disk.image }];
    if (gallery) {
        disk.image_swipes = ['/tree.png', disk.image];
        disk.file = { name: 'notes.txt' };
        disk.video = '/garden.mp4';
        local.media.unshift({ type: 'image', url: '/tree.png' });
        local.media.push({ type: 'video', url: '/garden.mp4' });
        Object.assign(local, { media_display: 'gallery', media_index: 1, files: [copy(disk.file)] });
        // The active snapshot can still be in the format read from disk.
        Object.assign(active(f.disk[0]), copy(disk));
        Object.assign(active(f.message), copy(disk));
    }
}

for (const gallery of [false, true]) {
    test('Round 6 legacy media stay in load order across three generations, gallery=' + gallery, async () => {
        const f = fixture({ single: true });
        oldImage(f, gallery);
        const old = copy(f.message.extra);
        const untouched = { mes: 'Earlier', extra: { image: '/earlier.png' } };
        f.disk.push(copy(untouched));
        f.ctx.chat.push({ mes: 'Earlier', extra: { media: [{ type: 'image', url: '/earlier.png' }] } });
        const release = await holdResult(f);
        assert.equal(f.disk[0].extra.image, '/flower.png');
        assert.equal(f.disk[0].extra.media, undefined);
        await release();
        await f.generate();
        await f.generate();
        assert.deepEqual(f.acks, ['sdj-1', 'sdj-2', 'sdj-3']);
        assert.equal(f.stale, false);
        assert.deepEqual(f.warnings, []);
        assert.deepEqual(f.disk[1], untouched);
        for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
            assert.deepEqual(extra.media.slice(0, old.media.length), old.media);
            assert.deepEqual(extra.files, old.files);
            assert.equal(extra.media.length, old.media.length + 3);
            assert.equal(extra.media_index, extra.media.length - 1);
        }
    });
}

for (const change of ['image', 'file', 'video', 'image_swipes', 'text', 'append', 'swipe']) {
    test('Round 6 legacy comparison still rejects a real edit to ' + change, async () => {
        const f = fixture();
        oldImage(f, true);
        const message = f.disk[0];
        if (change === 'text') message.mes = 'Changed';
        else if (change === 'append') f.disk.push({ mes: 'Next' });
        else if (change === 'swipe') {
            message.swipes.push('Next');
            message.swipe_info.push({ extra: {} });
        } else if (change === 'file') message.extra.file.name = 'other.txt';
        else if (change === 'image_swipes') message.extra.image_swipes.reverse();
        else message.extra[change] = '/other';
        const before = copy(f.disk);
        await f.generate();
        assert.deepEqual(f.disk, before);
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.submissions, []);
        assert.match(f.warnings.at(-1), /刷新/);
        assert.equal(f.stale, false);
    });
}

test('Round 6 removal preserves old media on a rendered message and its unrendered swipe', async () => {
    const f = fixture();
    await f.generate();
    const file = { name: 'notes.txt' };
    for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
        Object.assign(extra, { image: '/old.png', file });
    }
    f.ctx.chat = copy(f.disk);
    f.ctx.ensureMessageMediaIsArray(f.message);
    f.message.extra.media.splice(0, 1);
    await f.emit('MESSAGE_UPDATED', 0);
    assert.equal(f.dismissalAcks.length, 1);
    assert.equal(f.stale, false);
    assert.deepEqual(f.warnings, []);
    for (const extra of [f.disk[0].extra, active(f.disk[0])]) {
        assert.deepEqual(extra.media, [{ type: 'image', url: '/old.png' }]);
        assert.deepEqual(extra.files, [file]);
    }
});

for (const operation of ['attach', 'dismiss']) {
    for (const change of ['none', 'append', 'edit', 'variables']) {
        test('Round 6 refresh notice after ' + operation + ' with ' + change, async () => {
            const f = fixture();
            oldHeader(f);
            await f.generate();
            assert.deepEqual(f.warnings, []);
            const patch = f.app.api.patchChat;
            let patched = false;
            f.app.api.patchChat = async (body, ...rest) => {
                assert.equal(body.op, operation);
                patched = true;
                if (change === 'append') f.disk.push({ mes: 'New', extra: {} });
                if (change === 'edit') f.disk[0].mes = 'Updated';
                if (change === 'variables') f.header.variables.count++;
                return patch(body, ...rest);
            };
            if (operation === 'attach') {
                await f.generate();
                assert.deepEqual(f.acks, ['sdj-1', 'sdj-2']);
                assert.equal(media(f.disk[0].extra).length, 2);
            } else {
                f.message.extra.media.splice(0, 1);
                await f.emit('MESSAGE_UPDATED', 0);
                assert.equal(media(f.disk[0].extra).length, 0);
                assert.equal(f.dismissalAcks.length, 1);
            }
            assert.ok(patched);
            if (change === 'none') {
                assert.equal(f.stale, false);
                assert.deepEqual(f.warnings, []);
                return;
            }
            if (change === 'append') assert.equal(f.disk.at(-1).mes, 'New');
            if (change === 'edit') assert.equal(f.disk[0].mes, 'Updated');
            if (change === 'variables') assert.equal(f.header.variables.count, 2);
            assert.equal(f.stale, true);
            assert.match(f.warnings[0], /另一台设备.*安全合并.*磁盘.*发送消息.*编辑正文.*原生图库删除.*刷新.*覆盖/);
            await f.online();
            assert.equal(f.stale, true);
            assert.equal(f.warnings.length, 1);
            f.ctx.chat = copy(f.disk);
            await f.emit('CHAT_CHANGED');
            assert.equal(f.stale, false);
        });
    }
}

const swipeDates = { send_date: 12, gen_started: 10, gen_finished: 11 };

// Model the visible row after media migration and the host's first render.
// Leave the original JSON untouched for the real patch and verification paths.
function renderLegacyTarget(f) {
    f.ctx.chatMetadata = { integrity: 'generated-on-load', ...copy(f.rawHeader.chat_metadata ?? {}) };
    const m = f.message;
    f.ctx.ensureMessageMediaIsArray(m);
    m.swipes ??= [m.mes];
    m.swipe_id ??= 0;
    m.swipe_info = m.swipes.map(() => ({ ...swipeDates, extra: {} }));
    f.app.syncMesToSwipe(0);
}

for (const group of [false, true]) for (const format of ['no-swipes', 'no-swipe-info']) {
    test('Round 7 rendered ' + format + ' survives reload and removal, group=' + group, async () => {
        const f = fixture({ group });
        const head = group ? { chat_metadata: null } : { user_name: 'User', character_name: 'Guide' };
        f.rawHeader = copy(head);
        const target = f.disk[0];
        if (format === 'no-swipes') removeSwipes(target);
        else delete target.swipe_info;
        Object.assign(target, swipeDates);
        target.extra.image = '/legacy.png';
        const original = copy(target);
        f.fresh();
        renderLegacyTarget(f);
        const check = count => {
            const saved = f.disk[0];
            assert.deepEqual(f.rawHeader, head);
            assert.deepEqual({ ...saved, extra: original.extra }, original);
            assert.deepEqual(media(saved.extra), ['/legacy.png', ...Array.from({ length: count }, (_, i) =>
                '/user/images/story-director/sdc-' + (i + 1) + '/strip.png')]);
            assert.deepEqual(copy(active(f.message)), saved.extra);
            if (format === 'no-swipe-info') assert.deepEqual(f.message.swipe_info[0], { ...swipeDates, extra: {} });
            assert.deepEqual(f.warnings, []);
            assert.equal(f.stale, false);
        };
        await f.generate();
        check(1);
        await f.generate();
        check(2);
        f.fresh();
        renderLegacyTarget(f);
        await f.emit('APP_READY');
        await f.generate();
        check(3);
        assert.deepEqual(f.acks, ['sdj-1', 'sdj-2', 'sdj-3']);
        f.message.extra.media.splice(3, 1);
        await f.emit('MESSAGE_UPDATED', 0);
        assert.equal(f.dismissalAcks.length, 1);
        check(2);
    });
}

for (const snapshot of [null, 'invalid', undefined]) {
    test('Round 7 missing ID and undated active snapshot, entry=' + snapshot, async () => {
        const f = fixture();
        const saved = f.disk[0];
        delete saved.swipe_id;
        saved.swipes = [saved.mes, 'Other'];
        const sibling = { extra: { keep: true } };
        saved.swipe_info = snapshot === undefined ? [] : [snapshot, sibling];
        f.ctx.chat = copy(f.disk);
        f.message.swipe_id = 0;
        f.message.swipe_info = [{ extra: copy(saved.extra) }, snapshot === undefined ? { extra: {} } : copy(sibling)];
        const before = copy(saved.swipe_info);
        await f.generate();
        await f.generate();
        assert.deepEqual(f.acks, ['sdj-1', 'sdj-2']);
        assert.deepEqual(f.disk[0].swipe_info, before);
        assert.equal(Object.hasOwn(f.disk[0], 'swipe_id'), false);
        assert.deepEqual(f.warnings, []);
    });
}

for (const mode of ['pristine', 'tainted', 'multiple']) {
    test('Round 7 greeting macros follow the host sync rule for ' + mode + ' chats', async () => {
        const f = fixture();
        f.header = { tainted: mode === 'tainted' };
        f.ctx.chatMetadata = copy(f.header);
        const saved = f.disk[0];
        Object.assign(saved, swipeDates);
        saved.swipes = [false, 'Hello {{user}}', 'Last'];
        saved.swipe_info = [null, { extra: { old: true }, send_date: 1, keep: true }];
        if (mode === 'multiple') f.disk.push({ mes: 'Next', extra: {} });
        f.ctx.chat = copy(f.disk);
        const m = f.message;
        m.swipes = ['', mode === 'pristine' ? 'Hello {{user}}' : m.mes, 'Last'];
        m.swipe_info = [{ ...swipeDates, extra: {} }, { ...swipeDates, keep: true, extra: copy(m.extra) },
            { ...swipeDates, extra: {} }];
        const before = copy(f.disk);
        await f.generate();
        assert.deepEqual(f.acks, ['sdj-1']);
        assert.deepEqual(f.disk[0].swipes, before[0].swipes);
        assert.deepEqual(f.disk[0].swipe_info[0], null);
        assert.equal(f.disk[0].swipe_info.length, 2);
        assert.equal(f.disk[0].swipe_info[1].keep, true);
        assert.deepEqual(f.warnings, []);
    });
}

test('Round 7 only rendered assistant rows receive missing fields and active snapshots', async () => {
    const f = fixture();
    const rows = [
        { mes: 'Visible', extra: { image: '/old.png' } },
        { mes: 'Earlier', extra: {} },
        { mes: 'Hidden', swipes: ['Hidden'], swipe_id: 0, extra: {} },
        { mes: 'User', is_user: true, extra: {} },
        { mes: 'Notice', extra: { isSmallSys: true } },
        { mes: 'Updated', swipe_id: '0', swipes: ['Previous'], swipe_info: [{ extra: {} }], extra: {} },
        { mes: 'Last', swipe_id: 1, swipes: ['First', 'Last'], swipe_info: [{ extra: { keep: true } }, 1], extra: {} },
    ];
    f.disk.push(...copy(rows));
    const visible = { media: [{ type: 'image', url: '/old.png' }] };
    f.ctx.chat.push({ ...rows[0], extra: visible, swipes: ['Visible'], swipe_id: 0, swipe_info: [{ extra: copy(visible) }] },
        ...copy(rows.slice(1, 5)), { ...rows[5], swipe_id: 0, swipes: ['Updated'] },
        { ...rows[6], swipe_info: [{ extra: { keep: true } }, { extra: {} }] });
    await f.generate();
    assert.deepEqual(f.acks, ['sdj-1']);
    assert.deepEqual(f.disk.slice(1), rows);
    assert.deepEqual(f.warnings, []);
});

for (const group of [false, true]) {
    test('Round 7 rejects malformed metadata before binding, group=' + group, async () => {
        for (const chat_metadata of ['text', 0, false, []]) {
            const f = fixture({ group });
            f.rawHeader = { user_name: 'User', chat_metadata };
            f.ctx.chatMetadata = { integrity: 'generated-on-load' };
            await f.generate();
            assert.ok(!f.requests.includes('patchChat'));
            assert.deepEqual(f.submissions, []);
            assert.deepEqual(f.writes, []);
        }
    });
    test('Round 7 never discards a first message as a header, group=' + group, async () => {
        const f = fixture({ group });
        const first = { mes: '', user_name: 'User', chat_metadata: {} };
        f.disk.unshift(first);
        f.ctx.chat.unshift(copy(first));
        const saved = await f.app.readSavedChat(f.ctx);
        assert.equal(saved.header, null);
        assert.deepEqual(saved.messages[0], first);
    });
}

test('Round 7 group rows without metadata are never skipped', async () => {
    const f = fixture({ group: true });
    removeSwipes(f.message);
    removeSwipes(f.disk[0]);
    f.rawHeader = { user_name: 'User', character_name: 'Guide' };
    const saved = await f.app.readSavedChat(f.ctx);
    assert.equal(saved.header, null);
    assert.deepEqual(saved.messages[0], f.rawHeader);
    await f.generate();
    assert.deepEqual(f.writes, []);
    assert.deepEqual(f.submissions, []);
});

for (const head of [{ user_name: 'User' }, { character_name: 'Guide' }, { chat_metadata: null }]) {
    test('Round 7 empty metadata permits only the generated ID for ' + JSON.stringify(head), async () => {
        const f = fixture();
        f.rawHeader = copy(head);
        f.ctx.chatMetadata = { integrity: 'generated-on-load' };
        await f.generate();
        assert.deepEqual(f.acks, ['sdj-1']);
        assert.deepEqual(f.rawHeader, head);
        f.ctx.chatMetadata.variables = { flag: true };
        const before = copy(f.disk);
        await f.generate();
        assert.deepEqual(f.disk, before);
        assert.equal(f.submissions.length, 1);
        assert.match(f.warnings.at(-1), /刷新/);
    });
}

for (const change of ['changed-variable', 'changed-ID', 'changed-image', 'changed-text', 'switched swipe',
    'added swipe', 'inactive text', 'active text', 'active snapshot', 'user swipe', 'small system swipe', 'backfilled date']) {
    test('Round 7 strict comparison catches ' + change + ' alongside a rendered legacy row', async () => {
        const f = fixture();
        f.rawHeader = { chat_metadata: { integrity: 'original', variables: { flag: true } } };
        const legacy = f.disk[0];
        Object.assign(legacy, swipeDates);
        legacy.extra.image = '/old.png';
        delete legacy.swipe_info;
        const other = { mes: 'Next', extra: {}, swipes: ['First', 'Next'], swipe_id: 1,
            swipe_info: [{ extra: {} }, { extra: {} }] };
        const excluded = { mes: 'Notice', is_user: change === 'user swipe', extra: { isSmallSys: change === 'small system swipe' } };
        f.disk.push(other, excluded);
        f.ctx.chat = copy(f.disk);
        renderLegacyTarget(f);
        if (change === 'changed-variable') f.rawHeader.chat_metadata.variables.flag = false;
        if (change === 'changed-ID') f.rawHeader.chat_metadata.integrity = 'different';
        if (change === 'changed-image') legacy.extra.image = '/changed.png';
        if (change === 'changed-text') legacy.mes = 'Updated';
        if (change === 'switched swipe') other.swipe_id = 0;
        if (change === 'added swipe') {
            other.swipes.push('More');
            other.swipe_info.push({ extra: {} });
        }
        if (change === 'inactive text') legacy.swipes[0] = 'Changed';
        if (change === 'active text') other.swipes[1] = 'Changed';
        if (change === 'active snapshot') active(other).image = '/changed.png';
        if (change === 'user swipe' || change === 'small system swipe') {
            Object.assign(f.ctx.chat[2], { swipes: [excluded.mes], swipe_id: 0, swipe_info: [{ extra: copy(excluded.extra) }] });
        }
        if (change === 'backfilled date') f.message.swipe_info[0].send_date++;
        const before = copy(f.disk);
        await f.generate();
        assert.deepEqual(f.disk, before);
        assert.deepEqual(f.writes, []);
        assert.deepEqual(f.submissions, []);
        assert.deepEqual(f.acks, []);
        assert.match(f.warnings.at(-1), /刷新/);
    });
}
