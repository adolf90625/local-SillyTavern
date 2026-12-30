import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { clean, inputsFor } from '../storyboard.mjs';
import { Jobs } from '../jobs.mjs';
import { validate } from '../contract.mjs';

test('card scripts, styles and both JSON Patch spellings leave surrounding story intact', () => {
    const story = [
        '窗边', '<STYLE media="screen">\n.card { color: red; }\n</style>',
        '<details><script>const x = "</details>"</script>secret</details>',
        '她抬头', '<script type="module">\nif (a < b) show("海边");\n</SCRIPT>',
        '<JSONPatch>[{"op":"replace","path":"/场景","value":"街道"}]</JSONPatch>',
        '<JSON_Patch data-id="1">\nprivate\n</JSON_Patch>', '微笑。',
    ].join('');
    assert.equal(clean(story), '窗边 她抬头 微笑。');
    for (const tag of ['style', 'script', 'JSONPatch', 'JSON_Patch']) {
        assert.equal(clean('正文<' + tag + '>未结束'), '正文');
    }
});

test('card fences are opaque, including status variants, attributes, mixed case and unfinished blocks', () => {
    const fence = '\x60\x60\x60';
    for (const lang of ['HTML', 'css', 'jsonPatch', 'JSON_Patch', 'status', 'stat', '状态栏']) {
        const start = '开场' + fence + ' ' + lang + '\n<style>雨</style>\n<!--';
        assert.equal(clean(start + fence + '结尾'), '开场 结尾');
        assert.equal(clean(start), '开场');
    }
    assert.equal(clean('她推门。<em>你好</em>'), '她推门。 你好');
});

test('literal delimiters inside comments, scripts and patch values cannot swallow later prose', () => {
    assert.equal(clean('首<!-- \x60\x60\x60css -->尾'), '首尾');
    assert.equal(clean('首<script>const s = "<!--";</script>尾'), '首 尾');
    assert.equal(clean('首<JSONPatch>[{"value":"<script>"}]</JSONPatch>尾'), '首 尾');
    assert.equal(clean('首<style/><script src="local"/>尾'), '首 尾');
});

test('cleaning also covers context and card traits before prompt extraction', () => {
    const hidden = '<script>红发</script><style>蓝眼</style><JSONPatch>黑发</JSONPatch>';
    const input = inputsFor({ storyText: hidden + '转身', recentContext: ['街角' + hidden],
        characterCard: { description: hidden + '短发' } });
    assert.deepEqual(input, { story: '转身', context: ['街角'], appearance: 'short hair' });
});

test('card CG/illustration/cutin/StatusBlock tags strip inner filenames and status markup', () => {
    const story = [
        '她推开门。',
        '<cg>abc123/cg_bed.jpg</cg>',
        '<cgl>https://images.example/xyz/left.png</cgl>',
        '<cutin>eye_close.webp</cutin><cutinr>hand.webp</cutinr>',
        '<img>portrait_01.png</img><illustration>scene_99.jpg</illustration>',
        '轻声开口。',
        '<img src="https://images.example/a.png" alt="cg">',
        '继续走近。',
        '<StatusBlock>HP: 100 | 心情: 紧张</StatusBlock>',
    ].join('');
    assert.equal(clean(story), '她推开门。 轻声开口。 继续走近。');
});

test('only the open workshop dialog and its backdrop receive overlay z-index rules', async () => {
    const css = await readFile(new URL('../../../extensions/story-director/style.css', import.meta.url), 'utf8');
    const layers = [...css.replace(/\/\*[\s\S]*?\*\//g, '').matchAll(/([^{}]+)\{[^{}]*?z-index:\s*(\d+)/g)]
        .map(([, selector, level]) => [selector.trim(), Number(level)]);
    assert.deepEqual(layers, [
        ['dialog.sdr-dialog[open]', 2147483647],
        ['dialog.sdr-dialog::backdrop', 2147483646],
    ]);
});

const idle = { moss: { online: true, queueRunning: 0, queuePending: 0 } };
function cleanupFixture(t, { probe = async () => idle, free = async () => {} } = {}) {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const warn = t.mock.method(console, 'warn', () => {});
    const jobs = new Jobs({ probe: t.mock.fn(probe), moss: {
        queue: async () => ({ queue_running: [], queue_pending: [] }), free: t.mock.fn(free),
    } });
    t.after(() => jobs.exit());
    const tick = async () => { t.mock.timers.tick(5000); await nextTurn(); };
    return { jobs, tick, log: () => warn.mock.calls.flatMap(c => c.arguments).join(' ') };
}

test('offline MOSS stops cleanup immediately without /free or a pending retry', async t => {
    const { jobs, tick, log } = cleanupFixture(t, { probe: async () => ({ moss: { online: false } }) });
    jobs.lastFamily = 'wan';
    await jobs.cleanupVideo();
    await tick();
    assert.equal(jobs.probe.mock.callCount(), 1);
    assert.equal(jobs.moss.free.mock.callCount(), 0);
    assert.equal(jobs.lastFamily, null);
    assert.equal(jobs.releaseTimer, undefined);
    assert.match(log(), /MOSS 离线/);
});

for (const source of ['probe', 'free']) {
    test('connection refusal during ' + source + ' ends cleanup, even through an error cause', async t => {
        const { jobs, tick, log } = cleanupFixture(t, { [source]: async () => {
            const refused = Object.assign(new Error('private'), { code: 'ECONNREFUSED' });
            throw source === 'probe' ? new Error('failed', { cause: refused }) : refused;
        } });
        await jobs.cleanupVideo();
        await tick();
        assert.equal(jobs.probe.mock.callCount(), 1);
        assert.equal(jobs.releaseTimer, undefined);
        assert.match(log(), /MOSS 拒绝连接/);
        assert.doesNotMatch(log(), /private/);
    });
}

for (const reason of ['pending', 'failed', 'reserved']) {
    test('cleanup is bounded to three attempts when ' + reason, async t => {
        const { jobs, tick, log } = cleanupFixture(t, {
            probe: async () => reason === 'failed' ? idle : { moss: { ...idle.moss, queuePending: 1 } },
            free: async () => { throw new Error('transient'); },
        });
        await jobs.cleanupVideo();
        assert.ok(jobs.releaseTimer);
        const other = {};
        if (reason === 'reserved') jobs.active = other;
        for (let i = 0; i < 5; i++) await tick();
        assert.equal(jobs.probe.mock.callCount(), reason === 'reserved' ? 1 : 3);
        assert.equal(jobs.moss.free.mock.callCount(), reason === 'failed' ? 3 : 0);
        if (reason === 'reserved') assert.equal(jobs.active, other);
        assert.equal(jobs.releaseTimer, undefined);
        assert.match(log(), /3 次上限/);
    });
}

test('a deferred attempt stops on offline transition, shutdown cancels a new pending timer', async t => {
    let online = true;
    const { jobs, tick, log } = cleanupFixture(t, { probe: async () => ({ moss: { online, queueRunning: 1 } }) });
    await jobs.cleanupVideo();
    online = false;
    await tick();
    assert.match(log(), /离线/);
    assert.equal(jobs.releaseTimer, undefined);
    online = true;
    await jobs.cleanupVideo();
    await jobs.exit();
    await tick();
    assert.equal(jobs.probe.mock.callCount(), 3);
    assert.equal(jobs.releaseTimer, undefined);
});

test('legacy rerolls discard oversized planning inputs but fresh jobs still enforce limits', () => {
    const binding = { chatId: 'c', messageUid: 'm', characterName: 'A', characterAvatar: 'a.png', messageIndex: 0, swipeId: 0 };
    const long = 'x'.repeat(100001);
    const original = { binding, storyText: long, recentContext: [long], characterCard: { description: long, scenario: long } };
    const reroll = validate('comic', { ...original, options: { rerollComicId: 'sdc-old', rerollPanel: 2 } });
    assert.deepEqual(Object.keys(reroll), ['binding', 'options']);
    assert.equal(reroll.options.rerollPanel, 2);
    assert.throws(() => validate('comic', original));
    assert.throws(() => validate('comic', { ...original, options: { rerollPanel: 2 } }));
});

test('EJS blocks, nested macros, arbitrary code fences, status bars and standalone regexes are opaque', () => {
    const story = [
        '开场', '<% if (n > 0) { %>海边<% if (ok) { %>雨<% } %><% } else { %>森林<% } %>',
        '<%= n > 0 ? "教室" : "咖啡馆" %>', '{{setvar::scene::{{getvar::森林}}}}', '{{something::海滩}}',
        '\x60\x60\x60js\nconst x = "海边";\n\x60\x60\x60', '~~~python\nprint("森林")\n~~~',
        '<StatusBar class="x">森林</StatusBar>', '/海边|惊讶/gi', '/a\\/b/i', '<img alt="x">尾声',
    ].join('\n');
    assert.equal(clean(story), '开场 尾声');
    assert.equal(clean('故事<img>尾声'), '故事 尾声');
    assert.equal(clean('A/B 1 / 2 https://test.example/path'), 'A/B 1 / 2 https://test.example/path');
    assert.equal(clean('之前<% if (n > 0) { %>未结束'), '之前');
    const data = inputsFor({ storyText: story, recentContext: [story],
        characterCard: { description: '黑发\n/红发|蓝眼/gi\n{{setvar::eyes::紫瞳}}' } });
    assert.deepEqual(data, { story: '开场 尾声', context: ['开场 尾声'], appearance: 'black hair' });
});
