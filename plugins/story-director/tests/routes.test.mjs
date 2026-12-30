import test from 'node:test';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import path from 'node:path';
import { mkdtemp, rm, readFile, readdir, writeFile } from 'node:fs/promises';
import { setImmediate as nextTurn, setTimeout as sleep } from 'node:timers/promises';
import { crc32, deflateSync } from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { init, exit, info } from '../index.mjs';
import { Moss } from '../moss.mjs';
import { executable, stripPng, inspectVideo, stitch, MediaStore } from '../media-store.mjs';
import { blocker } from '../health.mjs';
const express = createRequire(import.meta.url)('express');

function pngChunk(type, data = Buffer.alloc(0)) {
    const chunk = Buffer.alloc(12 + data.length);
    chunk.writeUInt32BE(data.length);
    chunk.write(type, 4, 4, 'ascii');
    data.copy(chunk, 8);
    chunk.writeUInt32BE(crc32(chunk.subarray(4, -4)), chunk.length - 4);
    return chunk;
}

function pixelPng(gray, alpha) {
    const header = Buffer.alloc(13);
    header.writeUInt32BE(1, 0);
    header.writeUInt32BE(1, 4);
    header[8] = 8;
    header[9] = alpha === undefined ? 0 : 4; // Grayscale, optionally with alpha.
    const row = Buffer.from(alpha === undefined ? [0, gray] : [0, gray, alpha]);
    return Buffer.concat([
        Buffer.from('89504e470d0a1a0a', 'hex'), pngChunk('IHDR', header),
        pngChunk('IDAT', deflateSync(row)), pngChunk('IEND'),
    ]);
}

const png = pixelPng(0, 255);
function annotated(type, text = 'private story') {
    return Buffer.concat([png.subarray(0, 33), pngChunk(type, Buffer.from(text)), png.subarray(33)]);
}
test('strip PNG text chunks, reject truncation and drop trailing metadata', () => {
    for (const type of ['tEXt','zTXt','iTXt','eXIf','tIME']) {
        assert.deepEqual(stripPng(Buffer.concat([annotated(type), Buffer.from('private')])), png);
    }
    assert.deepEqual(stripPng(annotated('prIv')), png);
    assert.deepEqual(stripPng(annotated('prIv'), true), png);
    assert.deepEqual(stripPng(annotated('gAMA', 'abcd')), annotated('gAMA', 'abcd'));
    assert.throws(() => stripPng(annotated('tRNS')));
    assert.throws(() => stripPng(png.subarray(0, -2)));
    assert.throws(() => stripPng(Buffer.from('not png')));
});

async function workspace(t) {
    const root = await mkdtemp(path.join(import.meta.dirname, 'run-'));
    t.after(async () => {
        await exit();
        assert.equal(path.dirname(root), import.meta.dirname);
        await rm(root, { recursive: true, force: true });
    });
    return root;
}
function makeSegment(file, frames, size = '64x48', audio = false) {
    execFileSync(executable('ffmpeg'), [
        '-nostdin', '-v', 'error', '-f', 'lavfi', '-i', 'color=c=black:s=' + size + ':r=' + (audio ? 24 : 16),
        ...(audio ? ['-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo', '-c:a', 'aac', '-shortest'] : []),
        '-frames:v', String(frames), '-pix_fmt', 'yuv420p', '-c:v', 'libx264', file,
    ], { windowsHide: true });
}
function frameCount(file) {
    return Number(execFileSync(executable('ffprobe'), [
        '-v', 'error', '-select_streams', 'v:0', '-count_frames', '-show_entries', 'stream=nb_read_frames',
        '-of', 'csv=p=0', file,
    ], { windowsHide: true }));
}
test('actual FFmpeg trim + H.264 faststart, 2/3/4 silent segments and multi-segment audio', async t => {
    const root = await workspace(t);
    const first = path.join(root, 'a.mp4'), out = path.join(root, 'b.mp4');
    makeSegment(first, 81);
    const { signal } = new AbortController();
    await stitch(first, first, out, signal);
    assert.equal(frameCount(out), 161);
    const bytes = await readFile(out);
    assert.ok(bytes.indexOf('moov') < bytes.indexOf('mdat'));
    const firstInfo = await inspectVideo(out, false, signal);
    assert.equal(firstInfo.hasAudio, false);
    assert.ok(Math.abs(firstInfo.durationSec - 161 / 16) < 0.1);

    const out4 = path.join(root, 'wan20.mp4');
    await stitch([first, first, first, first], out4, signal, { audio: false, fps: 16 });
    assert.equal(frameCount(out4), 321);
    const fourthInfo = await inspectVideo(out4, false, signal);
    assert.equal(fourthInfo.hasAudio, false);
    assert.ok(Math.abs(fourthInfo.durationSec - 321 / 16) < 0.1);

    const audioSeg = path.join(root, 'h3.mp4'), outAudio3 = path.join(root, 'h3_15.mp4');
    makeSegment(audioSeg, 124, '64x48', true);
    await stitch([audioSeg, audioSeg, audioSeg], outAudio3, signal, { audio: true, fps: 24 });
    assert.equal(frameCount(outAudio3), 370);
    const info3 = await inspectVideo(outAudio3, true, signal);
    assert.equal(info3.hasAudio, true);
    assert.ok(info3.durationSec >= 15.3 && info3.durationSec <= 15.6);

    await writeFile(out, Buffer.alloc(0));
    await assert.rejects(inspectVideo(out, false, signal));
});

const binding = { chatId: 'chat', characterAvatar: 'avatar.png', characterName: '角色', messageUid: 'mid', messageIndex: 12, swipeId: 0 };
const comic = { binding, storyText: '推开门。伸手。微笑。', recentContext: [], characterCard: {},
    options: { style: 'anime', plannerModel: 'rules' } };
const gpu = { freeMiB: 20000, usedMiB: 2000, totalMiB: 22000 };

async function setup(t) {
    const root = await workspace(t);
    const env = { root, calls: [], uploads: [], graphs: [], pause: false, history: new Map(), media: new Map(), checks: [] };
    const probe = async opts => {
        env.checks.push(opts);
        if (env.cleanup && env.graphs.length > 1 && opts.kind === 'video') await env.cleanup;
        const reason = env.block || (opts.afterFree && env.afterFreeBlock) || (opts.activeJobId && 'job_active');
        return { ok: true, readyForArt: !reason, blocker: blocker(reason, opts.kind, gpu), activeJobId: opts.activeJobId ?? null,
            gpu: env.gpu ?? gpu, moss: { online: true, queueRunning: env.busy ? 1 : 0, queuePending: 0 } };
    };
    const moss = new Moss({
        interval: 5, subscribe: (_, fn) => { env.progress = fn; },
        request: async (port, url, { body, signal } = {}) => {
            assert.equal(port, 8189);
            env.calls.push(url);
            if (url.endsWith('/cancel')) return { cancelled: !env.cancelRefused };
            if (env.cancelRefused && url.startsWith('/api/jobs/')) return { status: 'in_progress' };
            if (url === '/free') {
                assert.deepEqual(body, { unload_models: true, free_memory: true });
                assert.ok(!signal.aborted);
                if (env.freeError) throw Error();
                if (env.reclaimedGpu) env.gpu = env.reclaimedGpu;
                return {};
            }
            assert.ok(signal instanceof AbortSignal);
            if (url === '/upload/image') {
                if (env.uploadError) throw Error();
                if (env.uploadGpu) env.gpu = env.uploadGpu;
                const image = body.get('image');
                env.uploads.push({ name: image.name, bytes: Buffer.from(await image.arrayBuffer()) });
                return { name: image.name, type: 'input', subfolder: '' };
            }
            if (url === '/prompt') {
                assert.equal(body.extra_data.extra_pnginfo.workflow.extra.VHS_MetadataImage, false);
                env.graphs.push(body.prompt);
                if (env.registration) await env.registration;
                if (env.rejectPrompt) throw Object.assign(new Error(), { status: 400 });
                env.id = body.prompt_id;
                const outputs = {};
                for (const [id, n] of Object.entries(body.prompt)) {
                    if (n.class_type === 'SaveImage') {
                        const filename = n.inputs.filename_prefix + '.png';
                        outputs[id] = { images: [{ filename, subfolder: '', type: 'output' }] };
                        env.media.set(filename, annotated('tEXt', 'private-' + id));
                    }
                    if (n.class_type === 'VHS_VideoCombine') {
                        const filename = n.inputs.filename_prefix + '.mp4';
                        outputs[id] = { gifs: [{ filename, type: 'output' }] };
                        env.media.set(filename, env.segments?.shift() ?? Buffer.from('movie'));
                    }
                }
                const messages = env.cached && [
                    ['execution_cached', { prompt_id: 'other', nodes: [] }],
                    ['execution_start', { prompt_id: env.id, timestamp: 1000 }],
                    ['execution_cached', { prompt_id: env.id, nodes: env.cached }],
                    ['execution_success', { prompt_id: env.id, timestamp: 2560 }],
                ];
                env.history.set(env.id, { outputs, status: { completed: true, messages } });
                env.progress({ prompt_id: env.id, node: env.sampleNode ?? '19', value: 4, max: 8 });
                return { prompt_id: env.id };
            }
            if (url.startsWith('/history/')) {
                const id = url.split('/').at(-1);
                if (env.historyError) return { [id]: { status: { status_str: 'error', messages: ['private story'] } } };
                return env.pause ? {} : { [id]: env.history.get(id) };
            }
            if (url.startsWith('/api/jobs/')) return { status: 'in_progress' };
            if (url === '/queue') return { queue_running: env.foreign ? [[1, 'other']] : [], queue_pending: [] };
            if (url.startsWith('/view?')) return env.media.get(new URLSearchParams(url.slice(6)).get('filename'));
            throw new Error(url);
        },
    });
    env.restart = async () => {
        const router = express.Router();
        await init(router, { moss, probe, memory: async () => gpu, pause: async ms => {
            assert.equal(ms, 2000);
            env.calls.push('wait-2000');
        } });
        env.call = (method, url, body = {}, who = 'alice', query = {}) => new Promise((resolve, reject) => {
            const base = path.join(root, who);
            const directories = { root: base, userImages: path.join(base, 'images'), files: path.join(base, 'files') };
            const req = { method, url, body, query, user: who ? { directories } : null, headers: {} };
            const res = {
                set(name, value) {
                    if (name === 'Cache-Control') env.cacheControl = value;
                    return this;
                },
                status(status) { this.code = status; return this; },
                json(data) { resolve({ code: this.code, data: structuredClone(data) }); },
            };
            router.handle(req, res, err => reject(err || new Error('route missing ' + url)));
        });
    };
    await env.restart();
    env.get = (url, who, query) => env.call('GET', url, {}, who, query);
    env.post = (url, body, who) => env.call('POST', url, body, who);
    env.wait = async (jobId, state = 'completed') => {
        const deadline = Date.now() + 30000;
        while (Date.now() < deadline) {
            const { data } = await env.get('/jobs/' + jobId);
            if (data.state === state) return data;
            if (data.state === 'failed') assert.fail(JSON.stringify(data));
            await sleep(10);
        }
        assert.fail('Timed out waiting for ' + state);
    };
    env.create = async (options = {}) => {
        const { code, data } = await env.post('/jobs/comic', { ...comic, options: { ...comic.options, ...options } });
        assert.equal(code, 202);
        assert.equal(data.state, 'planning');
        return env.wait(data.jobId);
    };
    return env;
}

const dismissal = {
    binding: { chatId: 'chat', characterAvatar: 'avatar.png', messageUid: 'mid', swipeId: 0 },
    url: '/user/images/story-director/sdc-1/panel-1.png', comicId: 'sdc-1', jobIds: ['sdj-1'],
};

test('dismissals survive restart, isolate users and chats, and ACK only the original target', async t => {
    const env = await setup(t);
    const list = async (user = 'one', chatId = 'chat') => (await env.get('/dismissals', user, { chatId })).data.dismissals;
    const movie = { binding: dismissal.binding, url: '/user/files/story-director/sdv-1.mp4' };
    const group = { ...dismissal, binding: { ...dismissal.binding, groupId: 'team' } };
    const other = { ...dismissal, binding: { ...dismissal.binding, chatId: 'other' } };
    for (const entry of [dismissal, movie, group, other, dismissal]) {
        env.cacheControl = undefined;
        assert.deepEqual(await env.post('/dismissals', entry, 'one'), { code: 200, data: { ok: true } });
        assert.equal(env.cacheControl, 'no-store');
    }
    await env.restart();
    env.cacheControl = undefined;
    assert.deepEqual(await list(), [dismissal, movie, group]);
    assert.equal(env.cacheControl, 'no-store');
    assert.deepEqual(await list('one', 'other'), [other]);
    assert.deepEqual(await list('two'), []);
    await env.post('/dismissals/ack', dismissal, 'two');
    for (const change of [{ swipeId: 1 }, { characterAvatar: 'b.png' }, { messageUid: 'other' }]) {
        await env.post('/dismissals/ack', { ...dismissal, binding: { ...dismissal.binding, ...change } }, 'one');
    }
    assert.deepEqual(await list(), [dismissal, movie, group]);
    for (let n = 0; n < 2; n++) {
        env.cacheControl = undefined;
        assert.deepEqual(await env.post('/dismissals/ack', { binding: dismissal.binding, url: dismissal.url }, 'one'),
            { code: 200, data: { ok: true } });
        assert.equal(env.cacheControl, 'no-store');
    }
    assert.deepEqual(await list(), [movie, group]);
    assert.deepEqual(await list('one', 'other'), [other]);
    assert.deepEqual(await readdir(path.join(env.root, 'one', 'story-director')), ['dismissals.json']);
    assert.equal((await env.get('/dismissals', '', { chatId: 'chat' })).code, 401);
    for (const url of ['/dismissals', '/dismissals/ack']) assert.equal((await env.post(url, dismissal, '')).code, 401);
    assert.deepEqual(env.calls, []);
});

test('dismissal routes reject prose, paths, malformed IDs, bindings, and unscoped queries', async t => {
    const env = await setup(t);
    for (const query of [{}, { chatId: ' ' }, { chatId: ['chat'] }, { chatId: 'chat', text: 'extra' },
        { chatId: 'a\nb' }, { chatId: '../x' }, { chatId: 'a'.repeat(1025) }]) {
        assert.equal((await env.get('/dismissals', 'one', query)).code, 400);
    }
    const badUrls = ['https://invalid.example/strip.png', '/user/images/story-director/sdc-1/../strip.png',
        '/user/images/story-director/sdc-1/panel-4.png', dismissal.url + '?a=1', dismissal.url + '#tag',
        '/user/images/story-director/bad/strip.png', '/user/files/story-director/sdv-1.png',
        '/user/files/story-director/clip.mp4', '/user/files/story-director/sdv-1%2fclip.mp4'];
    const badBindings = [{ chatId: '' }, { chatId: 0 }, { groupId: null }, { characterAvatar: '../x' },
        { messageUid: '' }, { messageUid: 'some words' }, { swipeId: -1 }, { swipeId: 0.5 },
        { swipeId: '0' }, { messageIndex: 1 }, { characterName: 'text' }, { text: 'extra' }];
    for (const change of [{ storyText: 'extra' }, { binding: null }, { comicId: 'sdc-2' }, { comicId: null },
        { jobIds: 'sdj-1' }, { jobIds: ['text'] }, { jobIds: Array(513).fill('sdj-1') },
        ...badUrls.map(url => ({ url })), ...badBindings.map(b => ({ binding: { ...dismissal.binding, ...b } }))]) {
        for (const route of ['/dismissals', '/dismissals/ack']) {
            assert.deepEqual(await env.post(route, { ...dismissal, ...change }, 'one'), { code: 400, data: { error: 'invalid_request' } });
        }
    }
    assert.deepEqual(await readdir(env.root), []);
});

test('corrupt dismissal data stays isolated from health, capabilities, jobs and valid rows', async t => {
    const env = await setup(t);
    const root = path.join(env.root, 'one', 'story-director');
    const file = path.join(root, 'dismissals.json');
    await env.post('/dismissals', dismissal, 'one');
    for (const raw of ['{', '{}', JSON.stringify([{ ...dismissal, text: 'extra' }, dismissal])]) {
        await writeFile(file, raw);
        await env.restart();
        assert.equal((await env.get('/health', 'one')).data.readyForArt, true);
        assert.equal((await env.get('/capabilities', 'one')).code, 200);
        assert.deepEqual((await env.get('/jobs', 'one')).data.jobs, []);
        assert.equal(await readFile(file, 'utf8'), raw);
        const valid = raw.startsWith('[') ? [dismissal] : [];
        assert.deepEqual((await env.get('/dismissals', 'one', { chatId: 'chat' })).data, { dismissals: valid });
        assert.deepEqual(JSON.parse(await readFile(file, 'utf8')), valid);
        assert.equal((await env.post('/dismissals', dismissal, 'one')).code, 200);
    }
    assert.equal((await readdir(root)).filter(name => name.endsWith('.corrupt')).length, 3);
});

test('real Express router, contract, persistence, ack and per-user isolation', async t => {
    const env = await setup(t);
    assert.equal(info.id, 'story-director');
    const { data: caps } = await env.get('/capabilities');
    assert.equal(caps.videoPresets.length, 12);
    assert.deepEqual(caps.styles.map(s => s.id), ['anime', 'stylized_fast', 'stylized_hq']);
    assert.deepEqual(caps.layouts, [{ id: '3panel', label: '3 格条漫' }, { id: 'single', label: '总结出单图' }]);
    assert.equal(caps.styles.length, 3);
    assert.equal((await env.get('/health')).data.readyForArt, true);
    assert.equal((await env.get('/health', '')).code, 401);
    const job = await env.create();
    assert.deepEqual(Object.keys(job).sort(), ['jobId','kind','state','stageLabel','progress','startedAt','updatedAt','binding','result','error','acked'].sort());
    assert.deepEqual(job.binding, binding);
    const { comicId, stripUrl, comic: manifest } = job.result;
    assert.equal(stripUrl, '/user/images/story-director/' + comicId + '/strip.png');
    assert.equal(manifest.panels.length, 3);
    assert.deepEqual([manifest.layout, manifest.orientation], ['3panel', 'landscape']);
    const file = path.join(env.root, 'alice/images/story-director', comicId, 'panel-2.png');
    assert.deepEqual(await readFile(file), png);
    await env.restart();
    assert.deepEqual((await env.get('/comics/' + comicId)).data, manifest);
    for (const url of ['/comics/' + comicId, '/jobs/' + job.jobId]) assert.equal((await env.get(url, 'bob')).code, 404);
    assert.equal((await env.post('/jobs/' + job.jobId + '/ack', {}, 'bob')).code, 404);
    assert.equal((await env.get('/jobs', 'alice', { chatId: 'other' })).data.jobs.length, 0);
    assert.deepEqual((await env.get('/jobs', 'alice', { pendingOnly: '1', chatId: 'chat' })).data.jobs, [job]);
    assert.deepEqual((await env.post('/jobs/' + job.jobId + '/ack')).data, { ok: true });
    assert.deepEqual((await env.get('/jobs', 'alice', { pendingOnly: '1' })).data.jobs, []);
    env.cached = Object.keys(env.graphs[0]).filter(id => !['19','29'].includes(id));
    const reroll = await env.post('/jobs/comic', { binding, options: {
        style: 'stylized_fast', rerollComicId: comicId, rerollPanel: 2, promptOverrides: [null,'changed'],
    } });
    const { result: { comic: next, cache } } = await env.wait(reroll.data.jobId);
    assert.deepEqual(cache, { executionMs: 1560, panels: [{ index: 1, hit: true }, { index: 3, hit: false }] });
    assert.ok(!env.calls.includes('/free'));
    assert.equal(next.style, 'anime');
    assert.equal(next.panels[1].prompt, 'changed');
    assert.equal(next.panels[0].seed, manifest.panels[0].seed);
    assert.equal(next.panels[2].prompt, manifest.panels[2].prompt);
    assert.deepEqual((await env.post('/gpu/release')).data, { ok: true, gpu: { freeMiB: 20000, usedMiB: 2000 } });
});

test('blockers, malformed parameters and path or LoRA attempts never submit', async t => {
    const env = await setup(t);
    env.block = 'gemma_running';
    assert.deepEqual(await env.post('/jobs/comic', comic), { code: 409, data: { error: 'blocked', blocker: blocker(env.block) } });
    for (const options of [{ unknownFlag: true }, { style: '../x' }, { style: 'retired' },
        { layout: 'portrait' }, { layout: null }, { layout: 'single', promptOverrides: ['A','B'] },
        { layout: 'single', rerollComicId: 'sdc-old', rerollPanel: 3 },
        { lora: 'x' }, { url: 'x' }, { promptOverrides: ['<lora:other:1>'] }, { rerollPanel: 2 }]) {
        assert.equal((await env.post('/jobs/comic', { ...comic, options })).code, 400);
    }
    for (const comicId of ['../secret', '/root', 'https://invalid.example']) {
        assert.equal((await env.post('/jobs/video', { binding, comicId, panelIndex: 1, presetId: 'wan_5s_640' })).code, 400);
    }
    assert.equal((await env.post('/jobs/video', { binding, comicId: 'sdc-test', panelIndex: 1, presetId: 'wan_5s_640', cameraMode: 'drone' })).code, 400);
    assert.equal((await env.get('/comics/sdc-..%2fx')).code, 400);
    for (const [path, request] of [
        ['/jobs/comic', { ...comic, options: { promptOverrides: ['New 黑发'] } }],
        ['/jobs/video', { binding, comicId: 'sdc-test', panelIndex: 1, presetId: 'wan_5s_640', motionOverride: '转身' }],
    ]) assert.deepEqual(await env.post(path, request), { code: 400, data: { error: 'english_required' } });
    assert.equal(env.calls.length, 0);
});

test('MOSS terminal errors preserve a safe cause without cancelling an already failed prompt', async t => {
    const env = await setup(t);
    env.historyError = true;
    const { data } = await env.post('/jobs/comic', comic);
    const failed = await env.wait(data.jobId, 'failed');
    assert.equal(failed.errorCode, 'moss_failed');
    assert.match(failed.error, /MOSS.*工作流/);
    assert.doesNotMatch(JSON.stringify(failed), /private story/);
    assert.ok(!env.calls.some(p => p.endsWith('/cancel')));
});

test('atomic GPU lock, progress, exact cancellation, no global interrupt', async t => {
    const env = await setup(t);
    env.pause = true;
    const [first, second] = await Promise.all([env.post('/jobs/comic', comic), env.post('/jobs/comic', comic, 'bob')]);
    assert.equal(first.code, 202);
    assert.equal(second.data.blocker.code, 'job_active');
    const { jobId } = first.data;
    const running = await env.wait(jobId, 'running');
    assert.equal(running.progress.current, 4);
    assert.match(running.stageLabel, /2\/3/);
    assert.equal((await env.get('/health', 'bob')).data.activeJobId, null);
    assert.equal((await env.post('/gpu/release')).code, 409);
    assert.equal((await env.post('/jobs/' + jobId + '/cancel', {}, 'bob')).code, 404);
    assert.equal((await env.post('/jobs/' + jobId + '/cancel')).data.state, 'cancelling');
    await env.wait(jobId, 'cancelled');
    assert.ok(env.calls.includes('/api/jobs/' + env.id + '/cancel'));
    assert.ok(!env.calls.includes('/interrupt'));
});

test('cancel during POST waits for registration, then cancels the returned ID once', async t => {
    const env = await setup(t);
    const pending = Promise.withResolvers();
    env.registration = pending.promise;
    const { data: { jobId } } = await env.post('/jobs/comic', comic);
    try {
        await env.wait(jobId, 'running');
        await env.post('/jobs/' + jobId + '/cancel');
        assert.equal(env.calls.filter(path => path.endsWith('/cancel')).length, 0);
        const record = await readFile(path.join(env.root, 'alice/story-director/jobs', jobId + '.json'), 'utf8');
        assert.ok(!record.includes(comic.storyText));
    } finally {
        pending.resolve();
    }
    await env.wait(jobId, 'cancelled');
    assert.deepEqual(env.calls.filter(path => path.endsWith('/cancel')), ['/api/jobs/' + env.id + '/cancel']);
});

test('restart reattaches to the original prompt without resubmission', async t => {
    const env = await setup(t);
    env.pause = true;
    const { data: { jobId } } = await env.post('/jobs/comic', comic);
    await env.wait(jobId, 'running');
    await env.restart();
    env.pause = false;
    const done = await env.wait(jobId);
    assert.equal(done.result.comic.panels.length, 3);
    assert.equal(env.calls.filter(url => url === '/prompt').length, 1);
});

for (const style of ['anime', 'stylized_fast', 'stylized_hq']) {
    test(style + ' single route stores exactly one clean PNG, rejects wrong indices before GPU work and rerolls', async t => {
        const env = await setup(t);
        const { result } = await env.create({ layout: 'single', style });
        const { comic: record, comicId } = result;
        assert.deepEqual([result.layout, result.orientation], ['single', 'portrait']);
        assert.deepEqual([record.layout, record.orientation, record.plannerUsed], ['single', 'portrait', 'rules']);
        assert.equal(record.panels.length, 1);
        const [panel] = record.panels;
        assert.equal(panel.index, 1);
        assert.equal(panel.url, '/user/images/story-director/' + comicId + '/panel-1.png');
        assert.equal(record.stripUrl, panel.url);
        assert.equal(result.stripUrl, panel.url);
        const dir = path.join(env.root, 'alice/images/story-director', comicId);
        assert.deepEqual(await readdir(dir), ['panel-1.png']);
        assert.deepEqual(await readFile(path.join(dir, 'panel-1.png')), png);
        assert.equal(env.calls.filter(p => p.startsWith('/view?')).length, 1);
        assert.deepEqual((await env.get('/comics/' + comicId)).data, record);
        const before = env.calls.length;
        for (const index of [2,3]) {
            assert.equal((await env.post('/jobs/video', { binding, comicId, panelIndex: index, presetId: 'wan_5s_640' })).code, 400);
            assert.equal((await env.post('/jobs/comic', { binding, options: { rerollComicId: comicId, rerollPanel: index } })).code, 400);
        }
        const options = { rerollComicId: comicId, rerollPanel: 1, style: 'stylized_hq' };
        assert.equal((await env.post('/jobs/comic', { binding, options: { ...options, promptOverrides: ['Text', null] } })).code, 400);
        assert.equal(env.calls.length, before);
        const submitted = await env.post('/jobs/comic', { binding, options: { ...options, promptOverrides: ['A fresh pose'] } });
        assert.equal(submitted.code, 202);
        const { result: next } = await env.wait(submitted.data.jobId);
        assert.equal(next.cache, undefined);
        assert.equal(next.comic.layout, 'single');
        assert.equal(next.comic.style, style);
        assert.notEqual(next.comicId, comicId);
        assert.notEqual(next.comic.panels[0].seed, panel.seed);
        assert.equal(next.comic.panels[0].prompt, 'A fresh pose');
        assert.deepEqual((await env.get('/comics/' + comicId)).data, record);
    });
}

test('a single checkpoint resumes from its only save node and never shows panel numbering', async t => {
    const env = await setup(t);
    env.pause = true;
    env.sampleNode = '9';
    const { data } = await env.post('/jobs/comic', { ...comic, options: { ...comic.options, layout: 'single' } });
    const running = await env.wait(data.jobId, 'running');
    assert.equal(running.stageLabel, '正在绘制单图…');
    assert.equal(running.progress.current, 4);
    await env.restart();
    env.pause = false;
    const { result } = await env.wait(data.jobId);
    assert.equal(result.comic.panels.length, 1);
    assert.equal(result.comic.orientation, 'portrait');
    assert.equal(env.calls.filter(url => url === '/prompt').length, 1);
    assert.equal(env.calls.filter(url => url.startsWith('/view?')).length, 1);
});

test('legacy jobs and manifests default to landscape on read without rewriting old files', async t => {
    const env = await setup(t);
    const job = await env.create();
    const { comicId, comic: record } = job.result;
    const dir = path.join(env.root, 'alice/story-director');
    const manifestFile = path.join(dir, 'manifests', comicId + '.json');
    const jobFile = path.join(dir, 'jobs', job.jobId + '.json');
    for (const value of [record, job.result]) {
        delete value.layout;
        delete value.orientation;
    }
    await writeFile(manifestFile, JSON.stringify(record));
    await writeFile(jobFile, JSON.stringify(job));
    await env.restart();
    const normalized = { ...record, layout: '3panel', orientation: 'landscape' };
    assert.deepEqual((await env.get('/comics/' + comicId)).data, normalized);
    assert.deepEqual((await env.get('/jobs/' + job.jobId)).data.result.comic, normalized);
    assert.deepEqual((await env.get('/jobs')).data.jobs[0].result.comic, normalized);
    assert.equal(await readFile(manifestFile, 'utf8'), JSON.stringify(record));
    assert.equal(await readFile(jobFile, 'utf8'), JSON.stringify(job));
    const { data } = await env.post('/jobs/comic', { binding, options: { rerollComicId: comicId, rerollPanel: 3 } });
    const { result } = await env.wait(data.jobId);
    assert.equal(result.comic.layout, '3panel');
    assert.equal(result.comic.panels[0].seed, record.panels[0].seed);
    assert.notEqual(result.comic.panels[2].seed, record.panels[2].seed);
});

test('hot VRAM is reused within anime and stylized but freed across families when low', async t => {
    const env = await setup(t);
    const warm = { usedMiB: 16000, freeMiB: 6000, totalMiB: 22000 };
    env.reclaimedGpu = gpu;
    await env.create();
    env.gpu = warm;
    await env.create({ layout: 'single' });
    await env.create({ layout: '3panel' });
    assert.ok(!env.calls.includes('/free'));
    await env.create({ style: 'stylized_fast', layout: 'single' });
    assert.equal(env.calls.filter(p => p === '/free').length, 1);
    env.gpu = warm;
    await env.create({ style: 'stylized_hq', layout: '3panel' });
    await env.create({ style: 'stylized_fast', layout: '3panel' });
    await env.create({ style: 'stylized_hq', layout: 'single' });
    assert.equal(env.calls.filter(p => p === '/free').length, 1);
    env.gpu = { ...warm, freeMiB: 1999 };
    await env.create({ style: 'stylized_hq', layout: 'single' });
    assert.equal(env.calls.filter(p => p === '/free').length, 2);
});

for (const [presetId, size, frames, audio] of [
    ['wan_5s_768', '576x832', 81, false], ['wan_10s_640', '512x768', 161, false], ['h3_5s_640', '512x768', 124, true],
]) {
    test(presetId + ' portrait upload, graph, published MP4 dimensions and frame count', async t => {
        const env = await setup(t);
        const { result: { comicId } } = await env.create({ layout: 'single' });
        const clip = path.join(env.root, 'portrait.mp4');
        makeSegment(clip, audio ? 124 : 81, size, audio);
        const segment = await readFile(clip);
        env.segments = frames === 161 ? [segment, segment] : [segment];
        const { code, data } = await env.post('/jobs/video', { binding, comicId, panelIndex: 1, presetId });
        assert.equal(code, 202);
        const { result } = await env.wait(data.jobId);
        assert.equal(result.panelIndex, 1);
        assert.equal(result.hasAudio, audio);
        assert.deepEqual(env.uploads[0].bytes, png);
        assert.equal(env.graphs.length, frames === 161 ? 3 : 2);
        for (const graph of env.graphs.slice(1)) {
            for (const id of audio ? [7,9] : [10,13]) {
                assert.equal(graph[id].inputs.width + 'x' + graph[id].inputs.height, size);
            }
        }
        const file = path.join(env.root, 'alice/files/story-director', result.videoId + '.mp4');
        assert.equal(frameCount(file), frames);
        const dimensions = execFileSync(executable('ffprobe'), ['-v', 'error', '-select_streams', 'v:0',
            '-show_entries', 'stream=width,height', '-of', 'csv=s=x:p=0', file], { windowsHide: true });
        assert.equal(dimensions.toString().trim(), size);
    });
}

test('cold video preflight returns 409 before upload when release or memory check fails', async t => {
    const env = await setup(t);
    const { result: { comicId } } = await env.create();
    env.afterFreeBlock = 'gpu_busy';
    const input = { binding, comicId, panelIndex: 1, presetId: 'wan_5s_640' };
    const { code, data } = await env.post('/jobs/video', input);
    assert.equal(code, 409);
    assert.equal(data.blocker.code, 'gpu_busy');
    assert.match(data.blocker.message, /14000 MiB 显存/);
    assert.deepEqual(env.calls.slice(-2), ['/free', 'wait-2000']);
    assert.equal(env.checks.at(-1).afterFree, true);
    env.freeError = true;
    assert.equal((await env.post('/jobs/video', input)).data.blocker.code, 'gpu_release_failed');
    env.freeError = false;
    env.block = 'moss_busy';
    assert.equal((await env.post('/jobs/video', input)).data.blocker.code, 'moss_busy');
    assert.equal(env.uploads.length, 0);
    assert.equal(env.graphs.length, 1);
    assert.equal(env.calls.filter(url => url === '/free').length, 2);
});

test('failed jobs survive restart for 30 minutes from failure, scoped and idempotently acknowledged', async t => {
    const env = await setup(t);
    const { result: { comicId } } = await env.create();
    const pending = async (chatId = 'chat', who = 'alice') => (await env.get('/jobs', who, { pendingOnly: '1', chatId }))
        .data.jobs.filter(j => j.state === 'failed');
    env.uploadGpu = { ...gpu, freeMiB: 13999 };
    const { data } = await env.post('/jobs/video', { binding, comicId, panelIndex: 1, presetId: 'h3_5s_640' });
    const job = await env.wait(data.jobId, 'failed');
    assert.equal(job.errorCode, 'gpu_busy');
    assert.match(job.error, /13999.*14000.*流畅无声/);
    assert.equal(env.calls.at(-1), '/free');
    assert.equal(env.graphs.length, 1);
    await env.restart();
    assert.deepEqual(await pending(), [job]);
    assert.deepEqual(await pending('other'), []);
    assert.deepEqual(await pending('chat', 'bob'), []);
    const file = path.join(env.root, 'alice/story-director/jobs', job.jobId + '.json');
    const past = Date.now() - 31 * 60 * 1000;
    await writeFile(file, JSON.stringify({ ...job, startedAt: past, updatedAt: past }));
    assert.deepEqual(await pending(), []);
    await writeFile(file, JSON.stringify({ ...job, startedAt: past }));
    assert.equal((await pending()).length, 1);
    for (let i = 0; i < 2; i++) assert.equal((await env.post('/jobs/' + job.jobId + '/ack')).code, 200);
    assert.deepEqual(await pending(), []);
});

test('all cold video starts release even at 20 GiB free, including early failure and cancellation', async t => {
    const env = await setup(t);
    const { result: { comicId } } = await env.create();
    for (const presetId of ['wan_5s_640','h3_5s_640','h3_5s_640']) {
        env.uploadError = presetId.startsWith('wan');
        env.pause = true;
        env.calls.length = 0;
        const { data } = await env.post('/jobs/video', { binding, comicId, panelIndex: 2, presetId });
        if (!env.uploadError) {
            await env.wait(data.jobId, 'running');
            await env.post('/jobs/' + data.jobId + '/cancel');
        }
        await env.wait(data.jobId, env.uploadError ? 'failed' : 'cancelled');
        assert.deepEqual(env.calls.slice(0,4), ['/queue', '/free', 'wait-2000', '/upload/image']);
        assert.equal(env.calls.at(-1), '/free');
        assert.equal(env.calls.filter(p => p === '/free').length, 2);
    }
});

test('video cleanup defers until the foreign queue drains', async t => {
    const env = await setup(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { result: { comicId } } = await env.create();
    env.pause = true;
    const { data } = await env.post('/jobs/video', { binding, comicId, panelIndex: 2, presetId: 'wan_5s_640' });
    await env.wait(data.jobId, 'running');
    env.busy = true;
    await env.post('/jobs/' + data.jobId + '/cancel');
    await env.wait(data.jobId, 'cancelled');
    assert.equal(env.calls.filter(p => p === '/free').length, 1);
    env.busy = false;
    t.mock.timers.tick(5000);
    await nextTurn();
    assert.equal(env.calls.filter(p => p === '/free').length, 2);
});

test('H3 job validates audio, overrides and real 124-frame mp4', async t => {
    const env = await setup(t);
    const { result: { comicId } } = await env.create();
    const file = path.join(env.root, 'audio.mp4');
    makeSegment(file, 124, '640x480', true);
    env.segments = [await readFile(file)];
    const { data } = await env.post('/jobs/video', { binding, comicId, panelIndex: 3, presetId: 'h3_5s_640',
        motionOverride: 'Slow blink', soundOverride: 'Gentle rain' });
    const { result } = await env.wait(data.jobId);
    assert.equal(result.hasAudio, true);
    assert.ok(Math.abs(result.durationSec - 124 / 24) < 0.1);
    assert.equal(frameCount(file), 124);
    assert.match(env.graphs[1][9].inputs.prompt, /Slow blink.*Gentle rain/);
    assert.deepEqual(env.graphs[1][3].inputs.model, ['1', 0]);
    assert.equal(env.calls.filter(url => url === '/free').length, 2);
});

test('restarting a video reconnects without an extra unload, upload or prompt', async t => {
    const env = await setup(t);
    const { result: { comicId } } = await env.create();
    const file = path.join(env.root, 'clip.mp4');
    makeSegment(file, 81, '640x480');
    env.segments = [await readFile(file)];
    env.pause = true;
    env.calls.length = 0;
    const { data } = await env.post('/jobs/video', { binding, comicId, panelIndex: 1, presetId: 'wan_5s_640' });
    await env.wait(data.jobId, 'running');
    await env.restart();
    assert.equal(env.calls.filter(p => p === '/free').length, 1);
    env.pause = false;
    const done = await env.wait(data.jobId);
    assert.ok(Math.abs(done.result.durationSec - 81 / 16) < 0.1);
    assert.deepEqual(env.calls.filter(p => ['/free', '/prompt', '/upload/image'].includes(p)),
        ['/free','/upload/image','/prompt','/free']);
});

test('Wan two-stage route uploads only selected panel and tail, frees and publishes 129 frames', async t => {
    const env = await setup(t);
    const { result: { comicId } } = await env.create();
    const file = path.join(env.root, 'alice/images/story-director', comicId, 'panel-2.png');
    const unique = pixelPng(255);
    await writeFile(file, unique);
    env.segments = [];
    for (const length of [81,49]) {
        const seg = path.join(env.root, length + '.mp4');
        makeSegment(seg, length, '640x480');
        env.segments.push(await readFile(seg));
    }
    const { code, data } = await env.post('/jobs/video', { binding, comicId, panelIndex: 2, presetId: 'wan_8s_640',
        motionOverride: 'Subtle blink', soundOverride: null });
    assert.equal(code, 202);
    assert.equal(data.state, 'preparing');
    const { result } = await env.wait(data.jobId);
    assert.deepEqual(env.uploads.map(u => u.bytes), [unique, png]);
    assert.equal(env.graphs[2][9].inputs.image, env.uploads[1].name);
    assert.equal(env.graphs[2][13].inputs.length, 49);
    assert.match(env.graphs[2][11].inputs.text, /Subtle blink/);
    assert.equal(env.calls.filter(p => p === '/free').length, 2);
    assert.ok(env.checks.some(o => o.afterFree));
    assert.equal(result.videoUrl, '/user/files/story-director/' + result.videoId + '.mp4');
    assert.ok(Math.abs(result.durationSec - 129 / 16) < 0.1);
    assert.equal(result.hasAudio, false);
    assert.equal(frameCount(path.join(env.root, 'alice/files/story-director', result.videoId + '.mp4')), 129);
});

test('15s Wan (3 segments) and 20s H3 (4 segments) keep hot VRAM between segments and stitch cleanly', async t => {
    const env = await setup(t);
    const { result: { comicId } } = await env.create({ layout: 'single' });
    assert.deepEqual(env.graphs[0][9].inputs.model, ['1', 0]);
    assert.equal(env.graphs[0][9].inputs.steps, 8);
    assert.match(env.graphs[0][6].inputs.text, /vertical illustration/);

    const wanSeg = path.join(env.root, 'w81.mp4');
    makeSegment(wanSeg, 81, '512x768', false);
    const wBytes = await readFile(wanSeg);
    env.segments = [wBytes, wBytes, wBytes];
    env.calls.length = 0;
    const { data: wJob } = await env.post('/jobs/video', { binding, comicId, panelIndex: 1, presetId: 'wan_15s_640', cameraMode: 'push_in' });
    const { result: wRes } = await env.wait(wJob.jobId);
    assert.ok(Math.abs(wRes.durationSec - 241 / 16) < 0.1);
    assert.equal(wRes.hasAudio, false);
    assert.match(env.graphs[1][11].inputs.text, /camera push-in/);
    assert.ok(!env.graphs[1][12].inputs.text.includes('camera pan'));
    assert.equal(frameCount(path.join(env.root, 'alice/files/story-director', wRes.videoId + '.mp4')), 241);
    assert.equal(env.calls.filter(p => p === '/free').length, 2);

    const h3Seg = path.join(env.root, 'h124.mp4');
    makeSegment(h3Seg, 124, '512x768', true);
    const hBytes = await readFile(h3Seg);
    env.segments = [hBytes, hBytes, hBytes, hBytes];
    env.calls.length = 0;
    const { data: hJob } = await env.post('/jobs/video', { binding, comicId, panelIndex: 1, presetId: 'h3_20s_640' });
    const { result: hRes } = await env.wait(hJob.jobId);
    assert.equal(hRes.hasAudio, true);
    assert.ok(hRes.durationSec >= 20.4 && hRes.durationSec <= 20.7);
    assert.equal(frameCount(path.join(env.root, 'alice/files/story-director', hRes.videoId + '.mp4')), 493);
    assert.equal(env.calls.filter(p => p === '/free').length, 2);
});

test('corrupt and mismatched jobs remain untouched while healthy prompts resume and other users stay isolated', async t => {
    const env = await setup(t);
    const warn = t.mock.method(console, 'warn', () => {});
    const completed = await env.create();
    env.pause = true;
    const { data: { jobId } } = await env.post('/jobs/comic', comic);
    await env.wait(jobId, 'running');
    const file = id => path.join(env.root, 'alice/story-director/jobs', id + '.json');
    const bad = new Map([['sdj-bad', '{"secret story":'], ['sdj-mismatch', JSON.stringify(completed)],
        ['sdj-null', 'null'], ['sdj-unknown', '{"state":"running"}']]);
    bad.set('sdj-incomplete', JSON.stringify({ ...completed, jobId: 'sdj-incomplete', state: 'running', _resume: { ids: [], input: {} } }));
    for (const [id, contents] of bad) await writeFile(file(id), contents);
    await env.restart();
    env.pause = false;
    for (const url of ['/capabilities', '/comics/' + completed.result.comicId, '/jobs/' + completed.jobId, '/jobs']) {
        assert.equal((await env.get(url)).code, 200);
    }
    const resumed = await env.wait(jobId);
    assert.ok(resumed.result.comicId);
    assert.equal(env.graphs.length, 2);
    const { code, data } = await env.get('/health');
    assert.equal(code, 200);
    assert.equal(data.readyForArt, false);
    assert.equal(data.unverifiedJobs, bad.size);
    assert.equal(data.blocker.code, 'job_unreadable');
    assert.equal((await env.post('/jobs/comic', comic)).code, 409);
    assert.equal((await env.post('/gpu/release')).code, 409);
    assert.equal((await env.get('/health', 'bob')).data.readyForArt, true);
    assert.equal((await env.get('/jobs')).data.jobs.length, 2);
    assert.equal((await env.get('/jobs/sdj-bad')).code, 409);
    const root = path.join(env.root, 'alice');
    const store = new MediaStore({ root, userImages: path.join(root, 'images'), files: path.join(root, 'files') });
    assert.throws(() => store.saveJob({ ...completed, jobId: 'sdj-bad' }), /job_unreadable/);
    for (const [id, contents] of bad) {
        assert.equal(await readFile(file(id), 'utf8'), contents);
        await rm(file(id));
    }
    assert.ok(warn.mock.callCount());
    assert.doesNotMatch(JSON.stringify(warn.mock.calls.map(c => c.arguments)), /secret story/);
    assert.equal((await env.get('/health')).data.readyForArt, true);
});

test('transient and persistent terminal write failures retry the same result without resubmission', async t => {
    const env = await setup(t);
    const saveJob = MediaStore.prototype.saveJob;
    const failed = Promise.withResolvers();
    const logs = t.mock.method(console, 'error', () => {});
    t.mock.method(console, 'warn', () => {});
    let attempts = 0, threshold = 2;
    t.mock.method(MediaStore.prototype, 'saveJob', function (job, resume) {
        if (job.state === 'completed' && ++attempts <= threshold) {
            if (attempts === 3) failed.resolve();
            throw Object.assign(new Error('full'), { code: 'ENOSPC' });
        }
        return saveJob.call(this, job, resume);
    });
    await env.create();
    assert.equal(attempts, 3);
    attempts = 0;
    threshold = Infinity;
    const { data: { jobId } } = await env.post('/jobs/comic', comic);
    await failed.promise;
    await nextTurn();
    assert.equal(attempts, 3);
    assert.equal(logs.mock.callCount(), 1);
    assert.equal((await env.post('/jobs/' + jobId + '/cancel')).code, 409);
    assert.equal((await env.post('/jobs/comic', comic)).code, 409);
    threshold = 0;
    const result = await env.wait(jobId);
    assert.equal(result.state, 'completed');
    assert.equal((await env.get('/comics/' + result.result.comicId)).code, 200);
    assert.equal(env.graphs.length, 2);
});

test('published video is durably completed before cleanup and late cancellation cannot discard it', async t => {
    const env = await setup(t);
    const { result: { comicId } } = await env.create();
    const clip = path.join(env.root, 'published.mp4');
    makeSegment(clip, 81, '640x480');
    env.segments = [await readFile(clip)];
    const cleanup = Promise.withResolvers();
    env.cleanup = cleanup.promise;
    try {
        const { data: { jobId } } = await env.post('/jobs/video', { binding, comicId, panelIndex: 1, presetId: 'wan_5s_640' });
        const done = await env.wait(jobId);
        assert.equal((await env.post('/jobs/' + jobId + '/cancel')).code, 409);
        const record = JSON.parse(await readFile(path.join(env.root, 'alice/story-director/jobs', jobId + '.json')));
        assert.equal(record.state, 'completed');
        assert.equal(record.result.videoUrl, done.result.videoUrl);
        assert.equal(frameCount(path.join(env.root, 'alice/files/story-director', record.result.videoId + '.mp4')), 81);
        const pending = (await env.get('/jobs', 'alice', { pendingOnly: '1' })).data.jobs;
        assert.ok(pending.some(job => job.jobId === jobId));
    } finally {
        cleanup.resolve();
    }
});

test('cancelled false for an active registration is reported as unconfirmed', async t => {
    const env = await setup(t);
    env.pause = true;
    env.cancelRefused = true;
    const { data: { jobId } } = await env.post('/jobs/comic', comic);
    await env.wait(jobId, 'running');
    await env.post('/jobs/' + jobId + '/cancel');
    assert.equal((await env.wait(jobId, 'failed')).errorCode, 'cancel_unconfirmed');
    assert.equal(env.calls.at(-1), '/api/jobs/' + env.id);
});

test('a fresh queue check vetoes global free and invalidates the previously warm family', async t => {
    const env = await setup(t);
    await env.create();
    env.foreign = true;
    const blocked = await env.post('/gpu/release');
    assert.equal(blocked.data.blocker.code, 'moss_busy');
    assert.equal(env.calls.at(-1), '/queue');
    assert.ok(!env.calls.includes('/free'));
    env.foreign = false;
    env.gpu = { ...gpu, freeMiB: 6000 };
    env.reclaimedGpu = gpu;
    await env.create();
    assert.equal(env.calls.filter(p => p === '/free').length, 1);
});

test('rejected prompt does not enable low-memory warm reuse', async t => {
    const env = await setup(t);
    await env.create();
    env.rejectPrompt = true;
    const { data } = await env.post('/jobs/comic', comic);
    await env.wait(data.jobId, 'failed');
    env.rejectPrompt = false;
    env.gpu = { ...gpu, freeMiB: 6200 };
    env.reclaimedGpu = gpu;
    await env.create();
    assert.equal(env.calls.filter(p => p === '/free').length, 1);
});

test('PNG checks every chunk CRC, dimensions and critical chunk order', () => {
    for (const offset of [16, 32, 48, png.length - 1]) {
        const broken = Buffer.from(png);
        broken[offset] ^= 1;
        assert.throws(() => stripPng(broken));
    }
    const zero = Buffer.from(png);
    zero.writeUInt32BE(0, 16);
    zero.writeUInt32BE(crc32(zero.subarray(12, 29)), 29);
    assert.throws(() => stripPng(zero));
    assert.throws(() => stripPng(annotated('IHDR')));
    assert.throws(() => stripPng(annotated('ABCD')));
    const broken = annotated('prIv');
    broken[43] ^= 1;
    assert.throws(() => stripPng(broken));
});

test('real ffprobe rejects wrong size, truncated frame count, frame rate and duration', async t => {
    const root = await workspace(t);
    const file = path.join(root, 'wrong.mp4');
    makeSegment(file, 1);
    const signal = new AbortController().signal;
    const expected = { width: 64, height: 48, frames: 1, fps: 16, durationSec: 1 / 16 };
    await inspectVideo(file, false, signal, expected);
    for (const change of [{ width: 640 }, { height: 480 }, { frames: 81 }, { fps: 24 }, { durationSec: 5 }]) {
        await assert.rejects(inspectVideo(file, false, signal, { ...expected, ...change }));
    }
});

test('wrong-size video is rejected before publication or the next segment', async t => {
    const env = await setup(t);
    const { result: { comicId } } = await env.create();
    const file = path.join(env.root, 'small.mp4');
    makeSegment(file, 81);
    env.segments = [await readFile(file)];
    const { data } = await env.post('/jobs/video', { binding, comicId, panelIndex: 1, presetId: 'wan_10s_640' });
    const failed = await env.wait(data.jobId, 'failed');
    assert.equal(failed.errorCode, 'media_failed');
    assert.equal(env.graphs.length, 2);
    assert.equal(failed.result, null);
});
