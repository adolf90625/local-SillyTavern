import test from 'node:test';
import assert from 'node:assert/strict';
import { registerHooks, createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { setImmediate as flush } from 'node:timers/promises';
import { readFile } from 'node:fs/promises';
const require = createRequire(import.meta.url);
const { selectAll, selectOne } = require('css-select');
const { parseDocument } = require('htmlparser2');
const { parse: parseCss } = require('@adobe/css-tools');
import { validate } from '../../../plugins/story-director/contract.mjs';
import { api, ApiError } from '../api.js';
import { attachResult } from '../binding.js';
import { fallbackCapabilities } from '../config.js';
import { createProgress, mountControls, openStudio, showIssue } from '../ui.js';

// Minimal DOM surface for running the real extension modules in Node without
// opening or saving any SillyTavern chat. Use the host's HTML/CSS parsers.
class Element extends EventTarget {
    constructor(name, attribs = {}) {
        super();
        Object.assign(this, { name, attribs, dataset: {}, children: [], parent: null, textContent: '' });
        if (name === 'input') this.checked = Object.hasOwn(attribs, 'checked');
    }
    get parentNode() { return this.parent; }
    get isConnected() { return Boolean(this.parent); }
    get type() { return 'tag'; }
    set type(value) { this.attribs.type = value; }
    get className() { return this.attribs.class; }
    set className(value) { this.attribs.class = value; }
    get classList() {
        return {
            add: name => { this.className += ' ' + name; },
            toggle: (name, value) => {
                const classes = new Set((this.className || '').split(/\s+/));
                if (value) classes.add(name);
                else classes.delete(name);
                this.className = [...classes].join(' ');
            },
        };
    }
    getAttribute(name) { return this.attribs[name]; }
    setAttribute(name, value) { this.attribs[name] = String(value); }
    removeAttribute(name) { delete this.attribs[name]; }
    querySelector(selector) { return selectOne(selector, this.children); }
    querySelectorAll(selector) { return selectAll(selector, this.children); }
    append(...nodes) {
        for (const node of nodes) {
            node.remove();
            node.parent = this;
            this.children.push(node);
        }
    }
    before(node) { this.parent.append(node); }
    after(node) { this.parent.append(node); }
    remove() {
        if (this.parent) this.parent.children.splice(this.parent.children.indexOf(this), 1);
        this.parent = null;
    }
    replaceChildren(...nodes) {
        for (const child of [...this.children]) child.remove();
        this.append(...nodes);
    }
    insertAdjacentHTML(_, html) {
        function convert(node) {
            const el = new Element(node.name, node.attribs);
            if (node.name === 'option') el.textContent = node.children[0]?.data;
            el.append(...node.children.filter(n => n.name).map(convert));
            return el;
        }
        this.append(...parseDocument(html).children.filter(n => n.name).map(convert));
    }
    click() { if (!this.disabled) this.dispatchEvent(new Event('click')); }
    showModal() { this.open = true; }
    close() { this.open = false; this.dispatchEvent(new Event('close')); }
    escape() { this.dispatchEvent(Object.assign(new Event('keydown', { cancelable: true }), { key: 'Escape' })); }
}
const comic = {
    style: 'anime', comicId: 'sdc-demo',
    panels: [1, 2, 3].map(index => ({ index, visual: 'frame ' + index, motion: 'blink', sound: 'rain',
        url: '/user/images/story-director/sdc-demo/panel-' + index + '.png' })),
};
const portrait = {
    ...comic, layout: 'single', orientation: 'portrait', panels: [comic.panels[0]],
    stripUrl: comic.panels[0].url,
};
const ready = { readyForArt: true, gpu: { freeMiB: 17000 }, moss: { online: true, queueRunning: 0, queuePending: 0 } };

test('portrait CSS contains the whole image and stacks the editor at narrow widths', async () => {
    const css = await readFile(new URL('../style.css', import.meta.url), 'utf8');
    const { rules, parsingErrors } = parseCss(css).stylesheet;
    assert.deepEqual(parsingErrors, []);
    const value = (list, selector, property) => list.find(rule => rule.selectors?.includes(selector))
        ?.declarations.find(d => d.property === property)?.value;
    assert.equal(value(rules, '.sdr-preview img', 'object-fit'), 'contain');
    assert.equal(value(rules, '.sdr-preview img', 'max-width'), '100%');
    assert.equal(value(rules, '.sdr-single-editor', 'grid-template-columns').match(/minmax/g).length, 2);
    const narrow = rules.find(r => r.type === 'media' && /max-width/.test(r.media));
    assert.equal(value(narrow.rules, '.sdr-single-editor', 'grid-template-columns'), 'minmax(0, 1fr)');
    assert.match(value(narrow.rules, '.sdr-preview img', 'max-height'), /^\d+dvh$/);
});

function dom(t, managed = false) {
    const doc = new Element('body');
    doc.body = doc;
    doc.createElement = name => new Element(name);
    doc.getElementById = id => doc.querySelector('#' + id);
    globalThis.document = doc;
    if (!managed) t.after(() => delete globalThis.document);
    return doc;
}

test('opening the studio checks video first, blocks low VRAM, supports retry and Escape', async t => {
    const doc = dom(t);
    let result = { ...ready, readyForArt: false, blocker: { code: 'gpu_busy', message: '显存低于 14000 MiB。', hint: '请先释放显存。' } };
    const check = t.mock.method(api, 'health', async () => result);
    const release = t.mock.method(api, 'release', async () => ({}));
    const submissions = [];
    const view = openStudio({}, comic, { video: (v, input) => { v.lock(true); submissions.push(input); } });
    const start = doc.querySelector('.sdr-start');
    assert.equal(doc.querySelectorAll('.sdr-pick').length, 3);
    assert.equal(doc.querySelector('.sdr-preview'), null);
    assert.match(doc.querySelector('.sdr-estimate').textContent, /^640 × 480/);
    assert.equal(check.mock.calls[0].arguments[1], 'video');
    assert.equal(start.disabled, true);
    await flush();
    assert.match(doc.querySelector('.sdr-preflight span').textContent, /14000.*释放/);
    start.click();
    assert.equal(submissions.length, 0);
    result = ready;
    const recheck = doc.querySelectorAll('.sdr-preflight button').at(-1);
    assert.equal(recheck.textContent, '释放显存并复查');
    recheck.click();
    recheck.click();
    await flush();
    assert.equal(release.mock.callCount(), 1);
    assert.equal(start.disabled, false);
    const config = structuredClone(fallbackCapabilities);
    config.videoPresets.forEach(p => { if (p.tier === 'wan_640') p.tierLabel = '流畅档测试'; });
    config.styles[0].supportsPanelReroll = false;
    view.setCapabilities(config);
    assert.equal(doc.querySelectorAll('.sdr-redraw').length, 0);
    const durations = doc.querySelectorAll('[aria-label="视频时长"] button');
    assert.deepEqual(durations.map(b => b.textContent), ['5 秒', '10 秒', '15 秒', '20 秒']);
    const tiers = doc.querySelectorAll('[aria-label="视频档位"] button');
    assert.equal(tiers[0].textContent, '流畅档测试');
    durations[2].click();
    assert.match(doc.querySelector('.sdr-estimate').textContent, /241 帧.*15\.06/);
    doc.querySelectorAll('.sdr-pick')[1].click();
    start.click();
    start.click();
    assert.equal(submissions.length, 1);
    assert.equal(submissions[0].presetId, 'wan_15s_640');
    assert.equal(submissions[0].panelIndex, 2);
    view.reset();
    await flush();
    assert.equal(start.disabled, false);
    view.dialog.escape();
    assert.equal(view.dialog.open, false);
    assert.equal(doc.querySelector('dialog'), null);
    assert.ok(check.mock.calls[0].arguments[0].aborted);
});

test('single preview has no panel picker, selects image 1 and sends edited motion and ambient audio', async t => {
    const doc = dom(t);
    t.mock.method(api, 'health', async () => ready);
    const redraw = t.mock.fn();
    const send = t.mock.fn();
    const view = openStudio({}, portrait, { reroll: redraw, video: send });
    await flush();
    assert.equal(view.dialog.getAttribute('aria-label'), '🎬 生成竖屏视频');
    assert.equal(doc.querySelectorAll('.sdr-preview img').length, 1);
    assert.equal(doc.querySelector('.sdr-preview img').src, portrait.stripUrl);
    assert.equal(doc.querySelectorAll('.sdr-pick,.sdr-badge,.sdr-panels').length, 0);
    assert.equal(doc.querySelector('.sdr-redraw').textContent, '↻ 重画这图');
    doc.querySelector('.sdr-redraw').click();
    assert.deepEqual(redraw.mock.calls[0].arguments, [view, 1]);
    assert.equal(doc.querySelector('details summary').textContent, '动作与音效微调');
    assert.match(doc.querySelector('.sdr-estimate').textContent, /^512 × 768/);
    const [motion, sound] = doc.querySelectorAll('details textarea');
    assert.deepEqual([motion.value, sound.value], ['blink', 'rain']);
    assert.equal(sound.parentNode.hidden, true);
    const durations = doc.querySelectorAll('[aria-label="视频时长"] button');
    const presets = doc.querySelectorAll('[aria-label="视频档位"] button');
    const cameras = doc.querySelectorAll('[aria-label="运镜风格"] button');
    assert.deepEqual(cameras.map(b => b.textContent), ['固定微动', '缓慢推近', '轻柔环绕', '流畅大动作']);
    assert.equal(cameras[0].getAttribute('aria-pressed'), 'true');
    presets[1].click();
    assert.match(doc.querySelector('.sdr-estimate').textContent, /^576 × 832/);
    presets[2].click();
    assert.equal(sound.parentNode.hidden, false);
    durations[3].click();
    cameras[1].click();
    assert.equal(cameras[1].getAttribute('aria-pressed'), 'true');
    assert.match(doc.querySelector('.sdr-estimate').textContent, /493 帧.*20\.54/);
    motion.value = '  A gentle blink  ';
    motion.oninput();
    sound.value = 'Light rain';
    sound.oninput();
    doc.querySelector('.sdr-start').click();
    assert.deepEqual(send.mock.calls[0].arguments[1], {
        comicId: portrait.comicId, panelIndex: 1, presetId: 'h3_20s_640', cameraMode: 'push_in',
        motionOverride: 'A gentle blink', soundOverride: 'Light rain',
    });
    view.run({ kind: 'video' }, () => {});
    assert.equal(doc.querySelector('.sdr-working img').src, portrait.stripUrl);
    assert.equal(doc.querySelector('.sdr-editor').hidden, true);
    view.reset({ ...portrait, comicId: 'sdc-redraw', panels: [{
        ...portrait.panels[0], url: '/user/images/story-director/sdc-redraw/panel-1.png', motion: 'new motion',
    }] }, 1);
    await flush();
    assert.equal(doc.querySelector('.sdr-preview img').src, '/user/images/story-director/sdc-redraw/panel-1.png');
    assert.equal(motion.value, 'new motion');
    view.dialog.close();
});

test('local progress before the first poll follows the requested layout', t => {
    dom(t);
    const progress = createProgress(() => {});
    const job = { startedAt: Date.now(), kind: 'comic', layout: 'single' };
    const title = progress.node.querySelector('span');
    progress.update({ ...job, state: 'planning' });
    assert.equal(title.textContent, '正在总结剧情画面…');
    progress.update({ ...job, state: 'running' });
    assert.equal(title.textContent, '正在绘制单图…');
    progress.update({ ...job, layout: undefined, state: 'running' });
    assert.match(title.textContent, /3 格条漫/);
});

test('offline studio keeps reroll available, and closing ignores late health responses', async t => {
    const doc = dom(t);
    const pending = Promise.withResolvers();
    let retry = false;
    t.mock.method(api, 'health', async () => {
        if (retry) return pending.promise;
        throw new ApiError('本地服务离线');
    });
    const calls = [];
    const view = openStudio({}, comic, { reroll: (v, i) => { v.lock(true); calls.push(i); } });
    await flush();
    assert.match(doc.querySelector('.sdr-preflight span').textContent, /离线/);
    assert.equal(doc.querySelector('.sdr-start').disabled, true);
    const redraw = doc.querySelector('.sdr-redraw');
    redraw.click();
    redraw.click();
    assert.deepEqual(calls, [1]);
    retry = true;
    view.reset();
    view.dialog.escape();
    pending.resolve(ready);
    await flush();
    assert.equal(doc.querySelector('dialog'), null);
});

test('error modal keeps Chinese blocker and gray code, clipboard only contains diagnostic fields', async t => {
    const doc = dom(t);
    const copied = [];
    Object.defineProperty(navigator, 'clipboard', { configurable: true, value: { writeText: async value => copied.push(value) } });
    t.after(() => delete navigator.clipboard);
    t.mock.method(api, 'health', async () => ({ ...ready, token: '<TEST_VALUE>', binding: { chatId: 'secret' } }));
    let retries = 0;
    const dialog = showIssue(new ApiError('opaque', { code: 'moss_offline', message: '服务没启动', hint: '请检查端口' }, 409), () => retries++);
    await flush();
    assert.equal(doc.querySelector('.sdr-diagnostic').textContent, '状态：409 · moss_offline');
    assert.equal(doc.querySelectorAll('strong').at(-1).textContent, '服务没启动');
    const copy = doc.querySelectorAll('button').find(b => b.textContent === '复制诊断信息');
    copy.click();
    copy.click();
    await flush();
    assert.equal(copied.length, 1);
    assert.match(copied[0], /409 · moss_offline.*\n.*8189.*\n.*17000/);
    assert.doesNotMatch(copied[0], /secret|token|TEST_VALUE|opaque|服务没启动/);
    const retry = doc.querySelector('.sdr-primary');
    retry.click();
    retry.click();
    assert.equal(retries, 1);
    assert.equal(dialog.open, false);
});

let importId = 0;
async function extension(t, caps = fallbackCapabilities, extensionSettings = {}) {
    const doc = dom(t, true);
    doc.insertAdjacentHTML('beforeend', '<div id="chat"></div><div id="extensions_settings2"></div><input id="openai_media_inlining">');
    const html = await readFile(new URL('../settings.html', import.meta.url), 'utf8');
    const events = new EventEmitter();
    const ctx = {
        chatId: 'original', characterId: 0, characters: [{ avatar: 'a.png' }],
        chat: [{ extra: { storyDirector: { messageUid: 'uid' } } }],
        chatCompletionSettings: { media_inlining: true }, extensionSettings, powerUserSettings: {},
        eventSource: events, eventTypes: new Proxy({}, { get: (_, name) => name }), t: String.raw,
        renderExtensionTemplateAsync: async () => html, saveSettingsDebounced: t.mock.fn(),
    };
    const storage = new Map();
    let observeChat;
    Object.assign(globalThis, {
        window: new EventTarget(), SillyTavern: { getContext: () => ctx },
        toastr: { success() {}, warning() {}, info() {} },
        MutationObserver: class {
            constructor(callback) { this.callback = callback; }
            observe(target, options) {
                if (target === doc.getElementById('chat') && options.childList && options.subtree) observeChat = this.callback;
            }
        },
        sessionStorage: { getItem: key => storage.get(key), setItem: (k,v) => storage.set(k,v), removeItem: k => storage.delete(k) },
    });
    t.mock.method(globalThis, 'setInterval', () => {});
    t.mock.method(api, 'capabilities', async () => {
        if (!caps) throw new Error('offline');
        return caps;
    });
    t.mock.method(api, 'health', async () => ready);
    t.mock.method(api, 'pending', async () => ({ jobs: [] }));
    t.mock.method(api, 'dismissals', async () => ({ dismissals: [] }));
    t.mock.method(api, 'dismiss', async () => ({ ok: true }));
    t.mock.method(api, 'ackDismissal', async () => ({ ok: true }));
    t.mock.method(api, 'savedChat', async () => structuredClone(ctx.chat));
    const hook = registerHooks({ resolve(specifier, context, next) {
        if (specifier === '../../../constants.js') return {
            url: 'data:text/javascript,export const IMAGE_OVERSWIPE={ROLLOVER:"rollover"},SCROLL_BEHAVIOR={KEEP:"keep",ADJUST:"adjust",NONE:"none"}',
            shortCircuit: true,
        };
        if (specifier === '../../../../script.js') return { url: 'data:text/javascript,export function syncMesToSwipe(){}', shortCircuit: true };
        return next(specifier, context);
    } });
    let entry;
    try { entry = await import('../index.js?test=' + ++importId); }
    finally { hook.deregister(); }
    t.after(() => {
        entry.onDisable();
        for (const key of ['document','window','SillyTavern','toastr','MutationObserver','sessionStorage']) delete globalThis[key];
    });
    await flush();
    return { doc, ctx, events, storage, observeChat };
}

const rpbizkit = 'rpbizkit-gemma4-v2-q8';
const gemma = 'gemma4-26b-a4b';

function seedStrip(message) {
    const stripUrl = '/user/images/story-director/sdc-old/strip.png';
    message.extra.media = [{ type: 'image', source: 'generated', url: stripUrl }];
    Object.assign(message.extra.storyDirector, { comicId: 'sdc-old', stripUrl });
}

test('planner selector defaults to Qwen3, saves RPBizkit or Gemma and posts them for both layouts', async t => {
    const { doc, ctx, events } = await extension(t);
    const selector = doc.querySelector('#story-director-settings select.sdr-planner');
    const options = selector.querySelectorAll('option');
    assert.deepEqual(options.map(o => [o.getAttribute('value'), o.textContent]), [
        [rpbizkit, 'RPBizkit-Gemma4-v2 Q8 旗舰精提（纯CPU·0显存）'],
        [gemma, 'Gemma4-26B-A4B 精提（纯CPU·0显存）'],
        ['qwen3-4b', 'Qwen3-4B (默认·极速)'],
        ['qwen3.5-4b', 'Qwen3.5-4B'],
        ['rules', '仅规则(最快)'],
    ]);
    assert.equal(selector.value, 'qwen3-4b');

    Object.assign(ctx, { saveChat: async () => {}, getRequestHeaders: () => ({}) });
    ctx.chat[0].mes = '她打开信封。';
    seedStrip(ctx.chat[0]);
    doc.querySelector('#chat').insertAdjacentHTML('beforeend',
        '<div class="mes" mesid="0"><div class="mes_media_wrapper"></div></div>');
    events.emit('MESSAGE_UPDATED');
    const posts = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
        posts.push({ url, method: init.method, body: JSON.parse(init.body) });
        return Response.json({ jobId: 'sdj-' + posts.length, state: 'planning' }, { status: 202 });
    });
    t.mock.method(api, 'job', async jobId => ({
        jobId, binding: posts.at(-1).body.binding, kind: 'comic', state: 'cancelled',
    }));
    for (const [index, expected] of [[0, rpbizkit], [1, gemma]]) {
        selector.value = options[index].getAttribute('value');
        selector.onchange();
        assert.equal(ctx.extensionSettings.storyDirector.plannerModel, expected);
        for (const [layoutIdx, layout] of [[0, '3panel'], [1, 'single']]) {
            doc.querySelectorAll('.sdr-quick .sdr-layout-options button')[layoutIdx].click();
            doc.querySelectorAll('.sdr-tools button')[1].click();
            await flush();
            assert.equal(selector.value, expected);
            const { url, method, body } = posts.at(-1);
            assert.equal(url, '/api/plugins/story-director/jobs/comic');
            assert.equal(method, 'POST');
            const { options } = validate('comic', body);
            assert.equal(options.layout, layout);
            assert.equal(options.plannerModel, expected);
        }
    }
    assert.equal(ctx.saveSettingsDebounced.mock.callCount(), 2 + 4);
    assert.equal(posts.length, 4);
});

for (const savedModel of [rpbizkit, gemma]) {
    test('saved ' + savedModel + ' selection is restored offline and survives capability reconciliation', async t => {
        const { doc, ctx } = await extension(t, null, { storyDirector: { plannerModel: savedModel } });
        const selector = doc.querySelector('.sdr-planner');
        assert.ok(selector.querySelector('option[value="' + savedModel + '"]'));
        assert.equal(selector.value, savedModel);
        api.capabilities.mock.mockImplementation(async () => fallbackCapabilities);
        window.dispatchEvent(new Event('online'));
        await flush();
        assert.equal(selector.value, savedModel);
        assert.equal(ctx.extensionSettings.storyDirector.plannerModel, savedModel);
        assert.equal(ctx.saveSettingsDebounced.mock.callCount(), 0);
    });
}

test('extension initializes both controls from capabilities, changes ST only on click and guards duplicate release', async t => {
    const caps = structuredClone(fallbackCapabilities);
    caps.styles[0].label = '动态画风';
    const { doc, ctx } = await extension(t, caps);
    for (const selector of ['.sdr-quick', '#story-director-settings']) {
        const root = doc.querySelector(selector);
        assert.equal(root.querySelector('.sdr-options button').textContent, '动态画风');
        assert.equal(root.querySelectorAll('[aria-label="画风"] button').length, 3);
        assert.match(root.querySelector('.sdr-style-note summary').textContent, /SFW/);
    }
    const reminder = doc.querySelector('.sdr-inlining');
    assert.equal(reminder.hidden, false);
    assert.equal(ctx.saveSettingsDebounced.mock.callCount(), 0);
    reminder.querySelector('button').click();
    await flush();
    assert.equal(ctx.chatCompletionSettings.media_inlining, false);
    assert.equal(reminder.hidden, true);
    assert.equal(ctx.saveSettingsDebounced.mock.callCount(), 1);
    doc.querySelectorAll('[aria-label="画风"] button')[1].click();
    assert.equal(ctx.extensionSettings.storyDirector.style, 'stylized_fast');
    const release = t.mock.method(api, 'release', async () => ({}));
    const button = doc.querySelectorAll('.sdr-status button')[1];
    button.click();
    button.click();
    await flush();
    assert.equal(release.mock.callCount(), 1);
    assert.equal(button.disabled, false);
});

test('The refresh warning stays visible outside collapsed controls until cleared', t => {
    const doc = dom(t);
    doc.insertAdjacentHTML('beforeend', '<div id="chat"></div>');
    const controls = mountControls({ enabled: true, layout: 'single', style: 'anime' }, {
        inlining: () => false, releasing: () => false, health() {}, release() {}, disableInlining() {},
    });
    const warning = doc.querySelector('.sdr-stale[role="alert"]');
    assert.equal(warning.hidden, true);
    assert.equal(warning.parentNode, doc.getElementById('chat').parentNode);
    controls.setStale(true);
    assert.equal(warning.hidden, false);
    assert.match(warning.textContent, /另一台设备.*合并.*发送消息.*编辑正文.*原生图库删除.*刷新.*覆盖/);
    controls.setHealth(ready);
    controls.refresh();
    assert.equal(warning.hidden, false);
    controls.setStale(false);
    assert.equal(warning.hidden, true);
});

test('first-row layout controls stay synced across both surfaces, styles and capsule', async t => {
    const { doc, ctx } = await extension(t);
    const roots = [doc.querySelector('.sdr-quick'), doc.querySelector('#story-director-settings')];
    const buttons = root => root.querySelectorAll('[aria-label="出图形式"] button');
    const capsule = doc.querySelector('.sdr-quick summary');
    for (const root of roots) {
        assert.equal(root.querySelector('.sdr-controls').children[0], root.querySelector('.sdr-layout'));
        assert.deepEqual(buttons(root).map(b => b.textContent), ['3 格条漫', '总结出单图']);
        assert.equal(buttons(root)[0].getAttribute('aria-pressed'), 'true');
    }
    assert.equal(capsule.textContent, '🎨 漫画工坊：3格 · 日漫 · 跟随角色');
    buttons(roots[1])[1].click();
    assert.equal(ctx.extensionSettings.storyDirector.layout, 'single');
    assert.equal(capsule.textContent, '🎨 漫画工坊：单图 · 日漫 · 跟随角色');
    for (const root of roots) {
        assert.equal(buttons(root)[1].getAttribute('aria-pressed'), 'true');
        assert.match(root.querySelector('[aria-label="画风"] button').textContent, /日漫 单图/);
    }
    roots[0].querySelectorAll('[aria-label="画风"] button')[1].click();
    assert.equal(roots[1].querySelectorAll('[aria-label="画风"] button')[1].getAttribute('aria-pressed'), 'true');
    assert.equal(capsule.textContent, '🎨 漫画工坊：单图 · 2.5D 极速 · 跟随角色');
    buttons(roots[0])[0].click();
    assert.equal(buttons(roots[1])[0].getAttribute('aria-pressed'), 'true');
    assert.match(roots[1].querySelector('[aria-label="画风"] button').textContent, /3 格/);
});

test('real entry point converts an old strip row to single, rerolls after toolbar switch and starts portrait video', async t => {
    const { doc, ctx, events } = await extension(t);
    globalThis.jQuery = row => row;
    t.after(() => delete globalThis.jQuery);
    Object.assign(ctx, { saveChat: async () => {}, ensureMessageMediaIsArray() {}, appendMediaToMessage: t.mock.fn() });
    ctx.chat[0].mes = '她含泪回头。';
    const record = ctx.chat[0].extra.storyDirector;
    seedStrip(ctx.chat[0]);
    doc.querySelector('#chat').insertAdjacentHTML('beforeend',
        '<div class="mes" mesid="0"><div class="extraMesButtons"></div><button class="sd_message_gen"></button><div class="mes_media_wrapper"></div></div>');
    events.emit('MESSAGE_UPDATED');
    const tools = () => doc.querySelectorAll('.sdr-tools button');
    assert.deepEqual(tools().map(b => b.textContent), ['🎬 选格生视频', '↻ 换档重画', '↻ 只重抽第3格']);
    const requests = [];
    let job;
    const submit = (kind, body, result) => {
        requests.push(body);
        job = { jobId: 'sdj-' + requests.length, binding: body.binding, kind, state: 'completed', startedAt: requests.length, result };
        return { jobId: job.jobId, state: kind === 'comic' ? 'planning' : 'preparing' };
    };
    t.mock.method(api, 'comic', async () => portrait);
    t.mock.method(api, 'submitComic', async body => {
        const comicId = requests.length ? 'sdc-second' : portrait.comicId;
        const stripUrl = '/user/images/story-director/' + comicId + '/panel-1.png';
        const comic = { ...portrait, comicId, stripUrl, panels: [{ ...portrait.panels[0], url: stripUrl }] };
        return submit('comic', body, { comicId, comic, stripUrl });
    });
    t.mock.method(api, 'submitVideo', async body => submit('video', body, {
        comicId: body.comicId, videoUrl: '/user/files/story-director/sdv-done.mp4', videoId: 'sdv-done',
    }));
    t.mock.method(api, 'job', async () => job);
    t.mock.method(api, 'ack', async () => ({}));
    const formats = doc.querySelectorAll('.sdr-quick .sdr-layout-options button');
    formats[1].click();
    assert.equal(tools().length, 3);
    tools()[1].click();
    await flush();
    assert.equal(requests[0].options.layout, 'single');
    assert.equal(record.layout, 'single');
    assert.deepEqual(tools().map(b => b.textContent), ['🎬 生成视频', '↻ 换档重画']);
    assert.equal(doc.querySelector('.sdr-camera').title, '生成视频');
    formats[0].click();
    assert.equal(tools().length, 2);
    tools()[0].click();
    await flush();
    doc.querySelector('.sdr-redraw').click();
    await flush();
    assert.equal(requests[1].options.rerollComicId, portrait.comicId);
    assert.equal(requests[1].options.rerollPanel, 1);
    assert.equal(requests[1].options.layout, 'single');
    assert.equal(requests[1].options.style, 'anime');
    assert.equal(record.comicId, 'sdc-second');
    doc.querySelector('.sdr-start').click();
    await flush();
    assert.equal(requests[2].comicId, 'sdc-second');
    assert.equal(requests[2].panelIndex, 1);
    assert.equal(requests[2].presetId, 'wan_5s_640');
    assert.equal(record.videoId, 'sdv-done');
    assert.equal(ctx.appendMediaToMessage.mock.callCount(), 3);
    assert.equal(doc.querySelector('dialog'), null);
    delete record.layout;
    events.emit('MESSAGE_SWIPED');
    await flush();
    assert.equal(tools().length, 3);
    assert.equal(doc.querySelector('.sdr-camera').title, '选格生视频');
});

test('legacy picker previews only surviving comics and waits for a click before requesting a manifest', async t => {
    const { doc, ctx, events } = await extension(t);
    const message = ctx.chat[0];
    const info = message.extra.storyDirector;
    const dismissed = '/user/images/story-director/sdc-removed/strip.png';
    info.dismissedUrls = [dismissed];
    const strip = '/user/images/story-director/sdc-strip/strip.png';
    message.extra.media = [strip, portrait.stripUrl, dismissed, strip, '/unrelated.png',
        '/user/images/story-director/sdc-strip/panel-2.png', '/user/files/story-director/sdv-clip.mp4'].map(url => ({ url }));
    doc.querySelector('#chat').insertAdjacentHTML('beforeend',
        '<div class="mes" mesid="0"><div class="extraMesButtons"></div><div class="mes_media_wrapper"></div></div>');
    const fetchComic = t.mock.method(api, 'comic', async () => portrait);
    events.emit('MESSAGE_UPDATED', 0);
    assert.deepEqual(doc.querySelectorAll('.sdr-tools button').map(b => b.textContent), ['🎬 选图生视频', '↻ 换档重画']);
    doc.querySelector('.sdr-camera').click();
    await flush();
    const dialog = doc.querySelector('dialog');
    assert.equal(dialog.open, true);
    assert.equal(dialog.getAttribute('aria-label'), '选择漫画');
    assert.deepEqual(dialog.querySelectorAll('.sdr-comic-picker img').map(img => img.src), [strip, portrait.stripUrl]);
    dialog.escape();
    assert.equal(doc.querySelector('dialog'), null);
    doc.querySelector('.sdr-tools button').click();
    await flush();
    assert.equal(fetchComic.mock.callCount(), 0);
    assert.equal(info.comicId, undefined);
    doc.querySelectorAll('.sdr-comic-picker button')[1].click();
    await flush();
    assert.equal(fetchComic.mock.callCount(), 1);
    assert.equal(fetchComic.mock.calls[0].arguments[0], portrait.comicId);
    assert.equal(info.comicId, portrait.comicId);
    assert.equal(info.layout, 'single');
    assert.equal(doc.querySelector('.sdr-comic-picker'), null);
    assert.equal(doc.querySelector('dialog').getAttribute('aria-label'), '🎬 生成竖屏视频');
});

test('offline capabilities retain static defaults, recovery is scoped and ack retries do not repeat dialogs', async t => {
    const { doc, events, ctx, storage } = await extension(t, null);
    assert.equal(doc.querySelector('.sdr-options button').textContent, fallbackCapabilities.styles[0].label);
    const binding = { chatId: 'original', messageUid: 'uid', characterAvatar: 'a.png', swipeId: 0 };
    const failed = { jobId: 'sdj-failed', state: 'failed', kind: 'video', error: '显存不足，请关闭其他程序。', errorCode: 'gpu_busy', binding };
    api.pending.mock.mockImplementation(async () => ({ jobs: [failed, { ...failed, jobId: 'sdj-old', acked: true },
        { ...failed, jobId: 'sdj-other', binding: { ...binding, swipeId: 1 } }, { ...failed, jobId: 'sdj-stop', state: 'cancelled' }] }));
    let offline = true;
    const ack = t.mock.method(api, 'ack', async () => { if (offline) throw new Error('dropped'); });
    ctx.chatId = 'other';
    events.emit('CHAT_CHANGED');
    await flush();
    assert.equal(doc.querySelector('dialog'), null);
    ctx.chatId = 'original';
    events.emit('CHAT_CHANGED');
    events.emit('MESSAGE_SWIPED');
    await flush();
    assert.equal(ack.mock.callCount(), 1);
    assert.equal(ack.mock.calls[0].arguments[0], failed.jobId);
    assert.equal(doc.querySelectorAll('dialog').length, 1);
    assert.match(doc.querySelectorAll('strong').at(-1).textContent, /视频生成失败.*显存/);
    assert.match(doc.querySelector('.sdr-diagnostic').textContent, /gpu_busy/);
    assert.deepEqual([...storage.values()], ['1']);
    doc.querySelector('dialog').escape();
    offline = false;
    events.emit('CHAT_CHANGED');
    await flush();
    events.emit('CHAT_CHANGED');
    await flush();
    assert.equal(ack.mock.callCount(), 2);
    assert.equal(storage.size, 0);
    assert.equal(doc.querySelector('dialog'), null);
});

test('duration and camera grids win the CSS cascade on desktop and wrap to two columns on mobile', async () => {
    const { rules } = parseCss(await readFile(new URL('../style.css', import.meta.url), 'utf8')).stylesheet;
    const mobile = rules.find(rule => rule.type === 'media' && /max-width/.test(rule.media));
    for (const group of ['sdr-durations', 'sdr-camera-modes']) {
        const selectors = ['.sdr-editor .sdr-options', '.sdr-editor .' + group];
        const columns = list => list.filter(rule => rule.selectors?.some(s => selectors.includes(s)))
            .flatMap(rule => rule.declarations.filter(d => d.property === 'grid-template-columns')).at(-1)?.value;
        assert.equal(columns(rules), 'repeat(4, minmax(0, 1fr))');
        assert.equal(columns([...rules, ...mobile.rules]), 'repeat(2, minmax(0, 1fr))');
    }
});

test('silent saves keep completions pending until UID, job and media are all on disk', async t => {
    const { ctx, events } = await extension(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const binding = { chatId: 'original', messageUid: 'uid', characterAvatar: 'a.png', swipeId: 0 };
    const job = { jobId: 'sdj-done', binding, state: 'completed', kind: 'comic',
        result: { comicId: 'sdc-done', stripUrl: '/user/images/story-director/sdc-done/strip.png' } };
    const disk = structuredClone(ctx.chat);
    ctx.saveChat = async () => {};
    ctx.ensureMessageMediaIsArray = () => {};
    api.pending.mock.mockImplementation(async () => ({ jobs: [job] }));
    api.savedChat.mock.mockImplementation(async () => disk);
    const ack = t.mock.method(api, 'ack', async () => ({}));
    events.emit('MESSAGE_SWIPE_DELETED');
    await flush();
    assert.equal(ctx.chat[0].extra.media.length, 1);
    assert.equal(ack.mock.callCount(), 0);
    disk[0].extra.storyDirector.jobIds = [job.jobId];
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(ack.mock.callCount(), 0);
    disk[0] = structuredClone(ctx.chat[0]);
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(ack.mock.callCount(), 1);
    assert.equal(ctx.chat[0].extra.media.length, 1);
    assert.equal(api.pending.mock.callCount(), 3);
});

function attachedGallery(ctx) {
    const binding = { chatId: 'original', messageUid: 'uid', characterAvatar: 'a.png', swipeId: 0 };
    const job = { jobId: 'sdj-image', binding, state: 'completed', kind: 'comic',
        result: { comicId: 'sdc-image', stripUrl: '/user/images/story-director/sdc-image/strip.png' } };
    const message = ctx.chat[0];
    ctx.ensureMessageMediaIsArray = () => {};
    message.extra.media = [{ type: 'audio', url: '/sound.ogg' }];
    assert.ok(attachResult(ctx, job).added);
    const snapshot = structuredClone(message.extra);
    snapshot.other = 'preserved';
    const sibling = structuredClone(snapshot);
    sibling.storyDirector.messageUid = 'another';
    Object.assign(message, { mes: 'first', swipe_id: 0, swipes: ['first', 'second'],
        swipe_info: [{ extra: snapshot }, { extra: sibling }] });
    return { job, message, snapshot, sibling };
}

test('deleting an unacknowledged image updates only the active swipe and recovery verifies removal before ACK', async t => {
    const { ctx, events } = await extension(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const { job, message, snapshot, sibling } = attachedGallery(ctx);
    const other = structuredClone(sibling);
    let disk = structuredClone(ctx.chat);
    ctx.saveChat = async () => {};
    api.pending.mock.mockImplementation(async () => ({ jobs: [job] }));
    api.savedChat.mock.mockImplementation(async () => disk);
    const ack = t.mock.method(api, 'ack', async () => ({}));
    const success = t.mock.method(toastr, 'success');
    message.extra.media.splice(1, 1);
    message.extra.media_index = 0;
    events.emit('MEDIA_ATTACHMENT_DELETED', job.result.stripUrl);
    assert.deepEqual(snapshot.media, message.extra.media);
    assert.notEqual(snapshot.media, message.extra.media);
    assert.equal(snapshot.media_index, 0);
    assert.equal(snapshot.other, 'preserved');
    assert.deepEqual(sibling, other);

    ctx.chat = structuredClone(ctx.chat);
    events.emit('APP_READY');
    await flush();
    assert.deepEqual(ctx.chat[0].extra.media, [{ type: 'audio', url: '/sound.ogg' }]);
    assert.equal(ack.mock.callCount(), 0);
    disk[0].extra = structuredClone(ctx.chat[0].extra);
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(ack.mock.callCount(), 0);
    disk = structuredClone(ctx.chat);
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(ack.mock.callCount(), 1);
    assert.equal(ack.mock.calls[0].arguments[0], job.jobId);
    assert.equal(success.mock.callCount(), 0);
});

test('delete all without deleting server files also clears the swipe used to create a branch', async t => {
    const { ctx, doc, observeChat } = await extension(t);
    const { message, snapshot, sibling } = attachedGallery(ctx);
    const other = structuredClone(sibling);
    ctx.saveChat = t.mock.fn(async () => {});
    doc.querySelector('#chat').insertAdjacentHTML('beforeend',
        '<div class="mes" mesid="0"><div class="mes_media_wrapper"></div></div>');
    const wrapper = doc.querySelector('.mes_media_wrapper');
    wrapper.closest = () => wrapper.parentNode;
    wrapper.matches = selector => selector === '.mes_media_wrapper';
    delete message.extra.media;
    delete message.extra.inline_image;
    const removal = { target: wrapper, removedNodes: [new Element('div')], addedNodes: [] };
    observeChat([removal]);
    await flush();
    const branch = structuredClone(message.swipe_info[message.swipe_id].extra);
    assert.equal(branch.media, undefined);
    assert.deepEqual(branch.storyDirector, message.extra.storyDirector);
    assert.equal(snapshot.other, 'preserved');
    assert.deepEqual(sibling, other);
    observeChat([removal]);
    await flush();
    // Both galleries were already empty in the saved chat.
    assert.equal(ctx.saveChat.mock.callCount(), 0);
    assert.equal(api.savedChat.mock.callCount(), 1);
    assert.equal(api.ackDismissal.mock.callCount(), 1);
});

test('loading an older chat repairs the active snapshot without a pending job or a deletion event', async t => {
    const { ctx, events } = await extension(t);
    const { message, snapshot, sibling } = attachedGallery(ctx);
    for (const extra of [message.extra, snapshot]) delete extra.storyDirector.attachedUrls;
    message.extra.media = [];
    const disk = structuredClone(ctx.chat);
    api.savedChat.mock.mockImplementation(async () => structuredClone(disk));
    events.emit('CHAT_CHANGED');
    await flush();
    assert.deepEqual(snapshot.media, []);
    assert.equal(sibling.media.length, 2);
    assert.equal(api.pending.mock.callCount(), 1);
    assert.equal(api.ackDismissal.mock.callCount(), 0);
});

test('deleting a video while its save is being verified prevents a stale ACK and a second attachment', async t => {
    const { ctx, events } = await extension(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const binding = { chatId: 'original', messageUid: 'uid', characterAvatar: 'a.png', swipeId: 0 };
    const job = { jobId: 'sdj-clip', binding, state: 'completed', kind: 'video',
        result: { comicId: 'sdc-image', videoId: 'sdv-clip', videoUrl: '/user/files/story-director/sdv-clip.mp4' } };
    const read = Promise.withResolvers();
    ctx.saveChat = async () => {};
    ctx.ensureMessageMediaIsArray = t.mock.fn();
    api.pending.mock.mockImplementation(async () => ({ jobs: [job] }));
    api.savedChat.mock.mockImplementationOnce(() => read.promise);
    const ack = t.mock.method(api, 'ack', async () => ({}));
    events.emit('APP_READY');
    await flush();
    const old = structuredClone(ctx.chat);
    assert.equal(old[0].extra.media[0].url, job.result.videoUrl);
    delete ctx.chat[0].extra.media;
    events.emit('MEDIA_ATTACHMENT_DELETED', job.result.videoUrl);
    read.resolve(old);
    await flush();
    assert.equal(ack.mock.callCount(), 0);
    ctx.chat = structuredClone(ctx.chat);
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(ack.mock.callCount(), 1);
    assert.equal(ctx.chat[0].extra.media, undefined);
    assert.equal(ctx.ensureMessageMediaIsArray.mock.callCount(), 1);
});

test('a missing saved UID blocks submission and broken successful POST responses trigger lookup only', async t => {
    const { doc, ctx, events } = await extension(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    Object.assign(ctx, { saveChat: async () => {}, getRequestHeaders: () => ({}) });
    ctx.chat[0].mes = '新的场景';
    seedStrip(ctx.chat[0]);
    doc.querySelector('#chat').insertAdjacentHTML('beforeend', '<div class="mes" mesid="0"><div class="mes_media_wrapper"></div></div>');
    events.emit('MESSAGE_UPDATED');
    const click = () => doc.querySelectorAll('.sdr-tools button')[1].click();
    const posts = t.mock.method(globalThis, 'fetch', async () => new Response('{"jobId":', { status: 202 }));
    api.savedChat.mock.mockImplementation(async () => []);
    click();
    await flush();
    assert.equal(posts.mock.callCount(), 0);
    api.savedChat.mock.mockImplementation(async () => structuredClone(ctx.chat));
    for (const response of [() => new Response('{"jobId":', { status: 202 }), () => Response.json({}),
        () => ({ ok: true, status: 202, json: async () => { throw new TypeError('dropped'); } })]) {
        posts.mock.mockImplementation(async () => response());
        const before = posts.mock.callCount();
        click();
        await flush();
        assert.equal(doc.querySelector('dialog'), null);
        t.mock.timers.tick(5000);
        await flush();
        assert.equal(api.pending.mock.callCount(), before + 1);
        assert.equal(posts.mock.callCount(), before + 1);
    }
});

test('inherited comic controls stay hidden on a new swipe and specific gallery preferences survive settings updates', async t => {
    const { doc, events, ctx } = await extension(t);
    ctx.powerUserSettings.image_overswipe = 'generate';
    events.emit('SETTINGS_UPDATED');
    assert.equal(ctx.powerUserSettings.image_overswipe, 'generate');
    const message = ctx.chat[0];
    Object.assign(message.extra.storyDirector, { comicId: 'sdc-old', sourceSwipeId: 0 });
    message.swipe_info = [{ extra: structuredClone(message.extra) }];
    message.swipe_id = 1;
    doc.querySelector('#chat').insertAdjacentHTML('beforeend', '<div class="mes" mesid="0"><div class="mes_media_wrapper"></div></div>');
    events.emit('MESSAGE_UPDATED');
    assert.equal(doc.querySelector('.sdr-tools'), null);
    events.emit('MESSAGE_RECEIVED', 0, 'swipe');
    assert.equal(message.extra.storyDirector, undefined);
    assert.equal(message.swipe_info[0].extra.storyDirector.comicId, 'sdc-old');
});

test('group recovery waits for the active swipe and its saved media before acknowledgement', async t => {
    const { ctx, events } = await extension(t);
    t.mock.timers.enable({ apis: ['setTimeout'] });
    ctx.groupId = 'group';
    ctx.groups = [{ id: 'group', members: ['a.png'] }];
    const message = ctx.chat[0];
    Object.assign(message, { original_avatar: 'a.png', mes: 'removed', swipe_id: 0,
        swipes: ['kept'], swipe_info: [{ extra: { storyDirector: { messageUid: 'kept' } } }] });
    const binding = { chatId: 'original', messageUid: 'kept', characterAvatar: 'a.png', swipeId: 1 };
    const job = { jobId: 'sdj-video', binding, state: 'completed', kind: 'video',
        result: { videoId: 'sdv-video', comicId: 'sdc-source', videoUrl: '/user/files/story-director/sdv-video.mp4' } };
    ctx.saveChat = async () => {};
    ctx.ensureMessageMediaIsArray = () => {};
    api.pending.mock.mockImplementation(async () => ({ jobs: [job] }));
    const ack = t.mock.method(api, 'ack', async () => ({}));
    events.emit('MESSAGE_SWIPE_DELETED', { messageId: 0, swipeId: 0, newSwipeId: 0 });
    await flush();
    assert.equal(api.pending.mock.callCount(), 0);
    message.mes = 'kept';
    message.extra = structuredClone(message.swipe_info[0].extra);
    events.emit('MESSAGE_SWIPED');
    await flush();
    assert.equal(ack.mock.callCount(), 0);
    message.swipe_info[0].extra = structuredClone(message.extra);
    t.mock.timers.tick(5000);
    await flush();
    assert.equal(ack.mock.callCount(), 1);
    assert.equal(message.extra.media.length, 1);
});

test('a retired planner is disabled while a valid offline selection remains selectable on an older server', async t => {
    const { doc, ctx } = await extension(t, { ...fallbackCapabilities, planners: ['rules'] },
        { storyDirector: { plannerModel: gemma, removedOption: true } });
    const planner = doc.querySelector('.sdr-planner');
    const option = planner.querySelector('option[value="' + gemma + '"]');
    assert.equal(option.disabled, true);
    assert.equal(planner.value, 'rules');
    assert.equal('removedOption' in ctx.extensionSettings.storyDirector, false);
    const legacy = structuredClone(fallbackCapabilities);
    delete legacy.planners;
    api.capabilities.mock.mockImplementation(async () => legacy);
    window.dispatchEvent(new Event('online'));
    await flush();
    assert.equal(option.disabled, false);
    assert.equal(planner.value, 'rules');
});
