import test from 'node:test';
import assert from 'node:assert/strict';
import { capabilities, presetFor } from '../../../plugins/story-director/contract.mjs';
import { api, ApiError, diagnostics, issueDetails } from '../api.js';
import { defaults, summary } from '../binding.js';
import { fallbackCapabilities, validCapabilities, reconcile, videoInfo, mediaInlined, turnOffInlining } from '../config.js';

test('offline controls mirror the HTTP contract and reject partial or duplicate lists', () => {
    assert.deepEqual(fallbackCapabilities, capabilities);
    assert.ok(validCapabilities(capabilities));
    for (const invalid of [null, {}, { ...capabilities, styles: [] },
        { ...capabilities, layouts: [] }, { ...capabilities, layouts: [capabilities.layouts[0], capabilities.layouts[0]] },
        { ...capabilities, layouts: [{ id: 'unknown', label: '未知' }] },
        { ...capabilities, styles: [{ id: 'other', label: 'other', supportsPanelReroll: true }] },
        { ...capabilities, styles: [{ id: 'anime', label: 'line' }] },
        { ...capabilities, cameraModes: [] },
        { ...capabilities, cameraModes: [{ id: 'drone', label: '无人机' }] },
        { ...capabilities, videoPresets: [...capabilities.videoPresets, capabilities.videoPresets[0]] }]) {
        assert.ok(!validCapabilities(invalid));
    }
    const settings = { ...defaults, style: 'obsolete' };
    const config = structuredClone(capabilities);
    config.styles[0].label = '云彩';
    reconcile(settings, config);
    assert.equal(settings.style, 'anime');
    assert.match(summary(settings, config), /云彩/);
});

test('layout defaults to three panels on old settings and on pre-layout servers', () => {
    assert.equal(defaults.layout, '3panel');
    const config = structuredClone(capabilities);
    const settings = { ...defaults, layout: 'single' };
    reconcile(settings, config);
    assert.equal(settings.layout, 'single');
    delete config.layouts;
    assert.ok(validCapabilities(config));
    reconcile(settings, config);
    assert.equal(settings.layout, '3panel');
    delete settings.layout;
    reconcile(settings, capabilities);
    assert.equal(settings.layout, '3panel');
});

test('all twelve presets (5/10/15/20s across 3 specs) distinguish playback duration, overlap and expected generation cost', () => {
    const seconds = ['5.06', '10.06', '15.06', '20.06', '5.06', '10.06', '15.06', '20.06', '5.17', '10.29', '15.42', '20.54'];
    assert.equal(capabilities.videoPresets.length, 12);
    for (const [index, preset] of capabilities.videoPresets.entries()) {
        const hint = videoInfo(preset);
        for (const orientation of ['portrait', 'landscape']) {
            const { width, height } = presetFor(preset.id, orientation);
            assert.ok(videoInfo(preset, orientation).startsWith(width + ' × ' + height + ' · '));
            assert.ok(videoInfo(preset, orientation).includes(seconds[index] + ' 秒'));
        }
        assert.ok(hint.includes(seconds[index] + ' 秒'));
        assert.match(hint, /预计/);
        assert.ok(preset.label.includes('约 ' + preset.durationSec + ' 秒'));
        if (preset.segmentFrames.length > 1) {
            assert.ok(preset.label.includes(preset.segmentFrames.length + '段无缝'));
            assert.ok(hint.includes(preset.segmentFrames.length + ' 段'));
        }
    }
});

test('only directly enabled ST media inlining is changed, including older settings aliases', () => {
    for (const name of ['chatCompletionSettings', 'oai_settings']) {
        let writes = 0, events = 0;
        const checkbox = new EventTarget();
        checkbox.checked = true;
        checkbox.addEventListener('input', () => events++);
        const ctx = { [name]: { media_inlining: true, inline_image_quality: 'auto' }, saveSettingsDebounced: () => writes++ };
        assert.ok(mediaInlined(ctx));
        assert.equal(writes, 0);
        assert.equal(turnOffInlining(ctx, checkbox), true);
        assert.equal(checkbox.checked, false);
        assert.equal(events, 1);
        assert.deepEqual(ctx[name], { media_inlining: false, inline_image_quality: 'auto' });
        assert.equal(mediaInlined(ctx), false);
        assert.equal(turnOffInlining(ctx, checkbox), false);
        assert.equal(writes, 1);
    }
    assert.equal(mediaInlined({ chatCompletionSettings: { media_inlining: 'true' } }), false);
});

test('diagnostics whitelist port states, numeric memory, queue and known codes only', () => {
    const error = new ApiError('私密正文', { code: 'moss_offline', message: '角色名' }, 409);
    const raw = diagnostics(error, {
        activeJobId: 'sdj-secret', binding: { chatId: 'secret' }, gemma: { online: true, detail: 'token' },
        moss: { online: false, queueRunning: 1, queuePending: 3, detail: '不复制' },
        gpu: { freeMiB: 12345, usedMiB: 'private-value', totalMiB: 24000, secret: '<TEST_VALUE>' },
    });
    for (const value of ['409 · moss_offline', '8189', '8097', '18098', '18119', '12345', '24000', '运行 1', '等待 3']) {
        assert.ok(raw.includes(value));
    }
    assert.doesNotMatch(raw, /secret|私密|角色名|token|不复制|private|api-key|TEST_VALUE/);
    assert.doesNotMatch(diagnostics({ code: 'sk_secret', status: 'secret' }), /secret/);
});

test('API preserves status, blocker and server error codes behind Chinese messages', async t => {
    globalThis.SillyTavern = { getContext: () => ({ getRequestHeaders: () => ({ 'X-CSRF-Token': '<TEST_VALUE>' }) }) };
    t.after(() => delete globalThis.SillyTavern);
    let result;
    const calls = t.mock.method(globalThis, 'fetch', async () => result);
    for (const [status, code] of [[400,'invalid_request'],[400,'english_required'],[500,'local_service_error'],[409,'gpu_busy']]) {
        result = Response.json(status === 409 ? { error: 'blocked', blocker: { code, message: '显存不足' } } : { error: code }, { status });
        await assert.rejects(api.submitVideo({}), err => {
            assert.ok(err instanceof ApiError);
            const details = issueDetails(err);
            assert.equal(details.code, code);
            assert.equal(details.status, status);
            assert.match(details.message, /[\u4e00-\u9fff]/);
            return true;
        });
    }
    result = Response.json({ ok: true });
    await api.health(undefined, 'video');
    assert.equal(calls.mock.calls.at(-1).arguments[0], '/api/plugins/story-director/health?kind=video');
    result = Response.json({ ok: true });
    await api.ack('sdj-1');
    const [url, init] = calls.mock.calls.at(-1).arguments;
    assert.equal(url, '/api/plugins/story-director/jobs/sdj-1/ack');
    assert.equal(init.method, 'POST');
    assert.equal(init.headers['X-CSRF-Token'], '<TEST_VALUE>');
    assert.equal(init.body, '{}');
});

test('old servers and offline defaults preserve valid planners and repair retired selections', () => {
    const legacy = { ...capabilities };
    delete legacy.planners;
    assert.ok(validCapabilities(legacy));
    assert.equal(validCapabilities({ ...legacy, planners: [] }), false);
    for (const plannerModel of capabilities.planners) {
        const settings = { ...defaults, plannerModel };
        reconcile(settings, legacy);
        assert.equal(settings.plannerModel, plannerModel);
    }
    const settings = { ...defaults, plannerModel: 'retired' };
    reconcile(settings, fallbackCapabilities);
    assert.deepEqual(settings, defaults);
    reconcile(settings, { ...capabilities, planners: ['rules'] });
    assert.equal(settings.plannerModel, 'rules');
});

test('saved chat verification uses the ST read endpoint for each chat type', async t => {
    globalThis.SillyTavern = { getContext: () => ({ getRequestHeaders: () => ({}) }) };
    t.after(() => delete globalThis.SillyTavern);
    const calls = t.mock.method(globalThis, 'fetch', async () => Response.json([]));
    const binding = { chatId: 'original', characterAvatar: 'a.png' };
    for (const [ctx, route, body] of [
        [{}, '/api/chats/get', { file_name: 'original', avatar_url: 'a.png' }],
        [{ groupId: 'group' }, '/api/chats/group/get', { id: 'original' }],
    ]) {
        assert.deepEqual(await api.savedChat(ctx, binding), []);
        const [url, init] = calls.mock.calls.at(-1).arguments;
        assert.equal(url, route);
        assert.deepEqual(JSON.parse(init.body), body);
        assert.equal(init.cache, 'no-store');
    }
});

test('dismissal requests encode the chat, avoid caching and keep the deletion POST alive', async t => {
    globalThis.SillyTavern = { getContext: () => ({ getRequestHeaders: () => ({}) }) };
    t.after(() => delete globalThis.SillyTavern);
    const calls = t.mock.method(globalThis, 'fetch', async () => Response.json({ ok: true }));
    const binding = { chatId: '夜晚 & 清晨', characterAvatar: 'a.png', messageUid: 'uid', swipeId: 0 };
    const entry = { binding, url: '/user/images/story-director/sdc-1/strip.png' };
    await api.dismiss(entry);
    await api.dismissals(binding.chatId);
    await api.ackDismissal(entry);
    assert.deepEqual(calls.mock.calls.map(({ arguments: [url, init] }) =>
        [url, init.method, init.cache, init.keepalive, init.body && JSON.parse(init.body)]), [
        ['/api/plugins/story-director/dismissals', 'POST', 'no-store', true, entry],
        ['/api/plugins/story-director/dismissals?chatId=' + encodeURIComponent(binding.chatId), 'GET', 'no-store', false, undefined],
        ['/api/plugins/story-director/dismissals/ack', 'POST', 'no-store', false, entry],
    ]);
});
