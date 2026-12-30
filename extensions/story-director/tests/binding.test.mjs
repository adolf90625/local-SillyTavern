import test from 'node:test';
import assert from 'node:assert/strict';
import {
    assetUrl, attachResult, comicRequest, createBinding, defaults, locate, sameTarget, summary, syncDeletedMedia,
} from '../binding.js';

function fixture() {
    let uid = 0;
    const ctx = {
        chatId: '夜晚 & 清晨', characterId: 0, uuidv4: () => 'uid-' + ++uid,
        characters: [{ avatar: 'a.png', name: '甲', data: {
            description: '角色描述', personality: '安静', scenario: '小屋', internalNote: '不要发送',
        } }],
        chat: [{ mes: '一' }, { mes: '二' }, { mes: '三' }, { mes: '四', swipe_id: 1, send_date: 12345 }, { mes: '五' }],
        ensureMessageMediaIsArray() {},
    };
    const binding = createBinding(ctx, 3);
    const job = {
        jobId: 'sdj-1', kind: 'comic', state: 'completed', binding, startedAt: 100,
        result: { comicId: 'sdc-1', stripUrl: '/user/images/story-director/sdc-1/strip.png' },
    };
    return { ctx, binding, job, message: ctx.chat[3] };
}

test('绑定持久化，楼层编号从零开始，生成完整契约且不泄漏其他角色字段', () => {
    const { ctx, binding } = fixture();
    assert.deepEqual(binding, {
        chatId: '夜晚 & 清晨', characterAvatar: 'a.png', characterName: '甲',
        messageUid: 'uid-1', messageIndex: 3, swipeId: 1,
    });
    ctx.chat = JSON.parse(JSON.stringify(ctx.chat));
    assert.deepEqual(createBinding(ctx, 3), binding);
    assert.deepEqual(comicRequest(ctx, binding, defaults), {
        binding, storyText: '四', recentContext: ['三', '二'],
        characterCard: { name: '甲', description: '角色描述', personality: '安静', scenario: '小屋' },
        options: { style: 'anime',
            plannerModel: 'qwen3-4b', rerollComicId: null, rerollPanel: null, promptOverrides: null },
    });
});

test('首楼无历史，重抽只发送绑定、原漫画标识和格号等选项', () => {
    const { ctx } = fixture();
    const binding = createBinding(ctx, 0);
    ctx.chat[0].extra.storyDirector.comicId = 'sdc-old';
    const body = comicRequest(ctx, binding, { ...defaults, style: 'stylized_hq' }, 3);
    assert.equal(binding.swipeId, 0);
    assert.deepEqual(comicRequest(ctx, binding, defaults).recentContext, []);
    assert.equal('recentContext' in body, false);
    assert.equal(body.options.rerollComicId, 'sdc-old');
    assert.equal(body.options.rerollPanel, 3);
    assert.equal(body.options.style, 'stylized_hq');
});

test('无聊天或不存在的消息无法绑定', () => {
    const { ctx } = fixture();
    assert.throws(() => createBinding(ctx, -1));
    assert.throws(() => createBinding({ ...ctx, chatId: '' }, 1));
    assert.equal(locate(ctx, {}), null);
});

for (const [reason, change] of [
    ['切换聊天', ctx => { ctx.chatId = '另一聊天'; }],
    ['切换角色', ctx => { ctx.characters[0].avatar = 'b.png'; }],
    ['切换分支', ctx => { ctx.chat[3].swipe_id = 0; }],
    ['删除原楼层', ctx => { ctx.chat.splice(3, 1); }],
    ['重复唯一标识', ctx => { ctx.chat.push(structuredClone(ctx.chat[3])); }],
]) {
    test(reason + '时拒绝回填且不修改任何消息', () => {
        const { ctx, job } = fixture();
        change(ctx);
        const before = structuredClone(ctx.chat);
        assert.equal(attachResult(ctx, job), null);
        assert.deepEqual(ctx.chat, before);
    });
}

test('ST 复制操作保留原楼唯一标识，新副本不能接走原任务', () => {
    const { ctx, binding, message } = fixture();
    const copy = structuredClone(message);
    copy.send_date = Date.now();
    ctx.chat.push(copy);
    assert.equal(locate(ctx, binding).message, message);
    assert.notEqual(createBinding(ctx, 5).messageUid, binding.messageUid);
    ctx.chat.splice(3, 1);
    assert.equal(locate(ctx, binding), null);
});

test('楼层上移后仍能定位，并保留原附件、文本及其他插件数据', () => {
    const { ctx, job, message, binding } = fixture();
    const original = { type: 'audio', url: '/old.mp3' };
    Object.assign(message.extra, { media: [original], media_display: 'list', custom: 22 });
    ctx.chat.shift();
    const target = attachResult(ctx, job);
    assert.equal(target.index, 2);
    assert.equal(target.message, message);
    assert.equal(message.mes, '四');
    assert.equal(message.extra.custom, 22);
    assert.equal(message.extra.media[0], original);
    assert.equal(message.extra.media_display, 'list');
    assert.equal(message.extra.media_index, 1);
    assert.deepEqual(message.extra.media[1], {
        type: 'image', url: job.result.stripUrl, source: 'generated', append_title: false,
    });
    assert.equal(message.extra.storyDirector.comicId, job.result.comicId);
    assert.ok(sameTarget(binding, createBinding(ctx, 2)));
    assert.ok(!sameTarget(binding, { ...binding, swipeId: 0 }));
});

test('图库默认显示最新视频；重复恢复、确认丢失不会增加附件', () => {
    const { ctx, job, message } = fixture();
    assert.equal(attachResult(ctx, job).added, true);
    assert.equal(message.extra.media_display, 'gallery');
    assert.equal(message.extra.inline_image, true);
    const video = { ...job, jobId: 'sdj-2', kind: 'video', startedAt: 200, result: {
        videoId: 'sdv-1', comicId: 'sdc-1', panelIndex: 2, presetId: 'wan_5s_640',
        videoUrl: '/user/files/story-director/sdv-1.mp4', durationSec: 5.06, hasAudio: false,
    } };
    assert.equal(attachResult(ctx, video).added, true);
    assert.equal(attachResult(ctx, video).added, false);
    assert.equal(attachResult(ctx, job).added, false);
    assert.equal(message.extra.media.length, 2);
    assert.equal(message.extra.media_index, 1);
    assert.equal(message.extra.media[1].type, 'video');
    assert.equal(message.extra.media[1].append_title, false);
    assert.equal(message.extra.storyDirector.comicId, 'sdc-1');
    assert.equal(message.extra.storyDirector.videoId, 'sdv-1');
});

test('乱序恢复不覆盖新漫画，未完成或取消时不写消息', () => {
    const { ctx, job, message } = fixture();
    for (const state of ['planning', 'running', 'cancelled', 'failed']) {
        assert.equal(attachResult(ctx, { ...job, state }), null);
    }
    assert.equal(message.extra.media, undefined);
    attachResult(ctx, { ...job, startedAt: 300, jobId: 'sdj-new',
        result: { comicId: 'sdc-new', stripUrl: '/user/images/story-director/sdc-new/strip.png' } });
    attachResult(ctx, job);
    assert.equal(message.extra.storyDirector.comicId, 'sdc-new');
    assert.equal(message.extra.media_index, 0);
});

test('分支切回可恢复，群聊使用发言角色', () => {
    const { ctx, message } = fixture();
    ctx.groupId = 'g';
    ctx.groups = [{ id: 'g', members: ['a.png', 'b.png'] }];
    ctx.characters.push({ name: '乙', avatar: 'b.png' });
    message.original_avatar = 'b.png';
    const binding = createBinding(ctx, 3);
    assert.equal(binding.characterName, '乙');
    message.swipe_id = 2;
    assert.equal(locate(ctx, binding), null);
    message.swipe_id = 1;
    assert.equal(locate(ctx, binding).message, message);
});

test('只接受工坊本地媒体，外站地址、越级目录和错误文件类型一律拒绝', () => {
    const { ctx, job, message } = fixture();
    for (const url of ['https://invalid.example/a.png', '//invalid.example/a.png', 'data:image/png,abc',
        '/user/images/story-director/../strip.png', '/user/files/story-director/sdv-x.mp4']) {
        assert.throws(() => attachResult(ctx, { ...job, result: { ...job.result, stripUrl: url } }));
    }
    assert.equal(message.extra.media, undefined);
    assert.ok(assetUrl('/user/images/story-director/sdc-code_2/panel-2.png'));
});

test('控制条摘要区分布局和画风', () => {
    assert.equal(summary(defaults), '🎨 漫画工坊：3格 · 日漫 · 跟随角色');
    assert.equal(summary({ ...defaults, layout: 'single' }), '🎨 漫画工坊：单图 · 日漫 · 跟随角色');
    assert.equal(summary({ ...defaults, style: 'stylized_fast' }), '🎨 漫画工坊：3格 · 2.5D 极速 · 跟随角色');
    assert.equal(summary({ ...defaults, layout: undefined }), summary(defaults));
    assert.equal(summary({ ...defaults, style: 'stylized_hq' }), '🎨 漫画工坊：3格 · 2.5D 精出 · 跟随角色');
    assert.match(summary({ ...defaults, enabled: false }), /已关闭/);
});

test('单图请求携带布局，旧任务、视频回填和重抽不会丢失新作品的布局', () => {
    const { ctx, job, message, binding } = fixture();
    const settings = { ...defaults, layout: 'single' };
    const { options } = comicRequest(ctx, binding, settings);
    assert.equal(options.layout, 'single');
    const stripUrl = '/user/images/story-director/sdc-2/panel-1.png';
    const single = { ...job, jobId: 'sdj-2', startedAt: 200, result: {
        comicId: 'sdc-2', stripUrl, comic: { layout: 'single', orientation: 'portrait' },
    } };
    assert.ok(attachResult(ctx, single).added);
    assert.equal(attachResult(ctx, single).added, false);
    const info = message.extra.storyDirector;
    assert.equal(info.layout, 'single');
    assert.equal(info.stripUrl, stripUrl);
    assert.equal(message.extra.media.length, 1);
    attachResult(ctx, job);
    assert.equal(info.layout, 'single');
    assert.equal(info.comicId, 'sdc-2');
    const reroll = comicRequest(ctx, binding, settings, 1);
    assert.equal(reroll.options.rerollComicId, 'sdc-2');
    assert.equal(reroll.options.rerollPanel, 1);
    assert.equal(reroll.options.layout, 'single');
    attachResult(ctx, { ...job, jobId: 'sdj-3', kind: 'video', startedAt: 300,
        result: { comicId: 'sdc-2', videoId: 'sdv-1', videoUrl: '/user/files/story-director/sdv-1.mp4' } });
    assert.equal(info.layout, 'single');
    attachResult(ctx, { ...job, jobId: 'sdj-4', startedAt: 400 });
    assert.equal(info.layout, '3panel');
});

test('continue changes the date in place and deleting a prior swipe preserves the original job', () => {
    const { ctx, message, binding, job } = fixture();
    message.send_date++;
    message.mes += '，续写';
    assert.equal(locate(ctx, binding).message, message);
    assert.equal(createBinding(ctx, 3).messageUid, binding.messageUid);
    message.swipes = ['旧分支', message.mes];
    message.swipe_info = [{}, { extra: structuredClone(message.extra) }];
    message.swipe_id = 0;
    message.swipes.shift();
    message.swipe_info.shift();
    assert.ok(attachResult(ctx, job).added);
    assert.equal(createBinding(ctx, 3).messageUid, binding.messageUid);
    assert.equal(locate(ctx, binding).message, message);
    message.swipes[0] = '不同文本';
    assert.equal(locate(ctx, binding), null);
});

test('a new swipe with inherited extra gets a fresh UID and no old gallery or task references', () => {
    const { ctx, job, message, binding } = fixture();
    attachResult(ctx, job);
    message.swipe_info = [{}, { extra: structuredClone(message.extra) }, { extra: structuredClone(message.extra) }];
    message.swipes = ['旧分支', message.mes, '新分支'];
    message.swipe_id = 2;
    message.mes = message.swipes[2];
    message.send_date++;
    delete message.extra.media;
    assert.equal(locate(ctx, binding), null);
    assert.notEqual(createBinding(ctx, 3).messageUid, binding.messageUid);
    assert.equal(message.extra.storyDirector.comicId, undefined);
    assert.equal(message.extra.storyDirector.jobIds, undefined);
    assert.equal(message.swipe_info[1].extra.storyDirector.comicId, job.result.comicId);
});

test('rerolls omit long source text, recent context and character cards', () => {
    const { ctx, job, message, binding } = fixture();
    attachResult(ctx, job);
    message.mes = ctx.chat[2].mes = ctx.characters[0].data.description = '字'.repeat(100001);
    const body = comicRequest(ctx, binding, defaults, 2);
    assert.deepEqual(Object.keys(body), ['binding', 'options']);
    assert.equal(body.options.rerollComicId, job.result.comicId);
});

test('a partially persisted task repairs the attachment without duplicating its ID', () => {
    const { ctx, job, message } = fixture();
    message.extra.storyDirector.jobIds = [job.jobId];
    assert.ok(attachResult(ctx, job).added);
    assert.equal(message.extra.media[0].url, job.result.stripUrl);
    assert.deepEqual(message.extra.storyDirector.jobIds, [job.jobId]);
    assert.equal(attachResult(ctx, job).added, false);
});

test('recovery after reload respects deletion of an older comic and of the last video', () => {
    const { ctx, job, message } = fixture();
    const newer = { ...job, jobId: 'sdj-new', startedAt: 200, result: {
        comicId: 'sdc-new', stripUrl: '/user/images/story-director/sdc-new/strip.png',
    } };
    const video = { ...job, jobId: 'sdj-video', kind: 'video', startedAt: 300, result: {
        comicId: 'sdc-new', videoId: 'sdv-demo', videoUrl: '/user/files/story-director/sdv-demo.mp4',
    } };
    for (const result of [job, newer, video]) assert.ok(attachResult(ctx, result).added);
    message.extra.media.splice(0, 1);
    ctx.chat = JSON.parse(JSON.stringify(ctx.chat));
    const extra = ctx.chat[3].extra;
    const before = structuredClone(extra);
    assert.equal(attachResult(ctx, job).deleted, true);
    assert.deepEqual(extra, before);

    delete extra.media;
    assert.equal(attachResult(ctx, video).deleted, true);
    assert.equal(attachResult(ctx, newer).deleted, true);
    assert.equal(extra.media, undefined);
    assert.deepEqual(extra.storyDirector.jobIds, [job.jobId, newer.jobId, video.jobId]);
});

test('legacy galleries distinguish a removed result from a new job using the same asset', () => {
    const { ctx, job, message } = fixture();
    Object.assign(message.extra.storyDirector, { jobIds: [job.jobId], ...job.result });
    message.extra.media = [];
    assert.equal(attachResult(ctx, job).deleted, true);
    assert.deepEqual(message.extra.media, []);
    assert.ok(attachResult(ctx, { ...job, jobId: 'sdj-new' }).added);
    assert.equal(message.extra.media.length, 1);
});

test('deletion sync ignores unrelated URLs, inherited branches and mismatched swipe identities', () => {
    const { ctx, job, message } = fixture();
    attachResult(ctx, job);
    const swipe = { extra: structuredClone(message.extra) };
    message.swipe_info = [{}, swipe];
    const before = structuredClone(swipe);
    assert.equal(syncDeletedMedia(message, job.result.stripUrl), false);
    message.extra.media = [];
    assert.equal(syncDeletedMedia(message, '/sound.ogg'), false);
    message.swipe_id = 2;
    message.swipe_info.push(structuredClone(swipe));
    assert.equal(syncDeletedMedia(message, job.result.stripUrl), false);
    assert.deepEqual(message.swipe_info[2], before);
    message.swipe_id = 1;
    message.extra.storyDirector.messageUid = 'other';
    assert.equal(syncDeletedMedia(message), false);
    assert.deepEqual(swipe, before);
});
