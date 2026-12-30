import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { setImmediate as nextTurn } from 'node:timers/promises';
import { models, RequestError, validate } from '../contract.mjs';
import { CpuPlanner } from '../cpu-planner.mjs';
import { inputsFor, rules, rulesSingle } from '../storyboard.mjs';

const gemma = 'gemma4-26b-a4b';
const rpbizkit = 'rpbizkit-gemma4-v2-q8';
const qwen = 'qwen3-4b';
import path from 'node:path';

const modelFile = name => path.join(process.env.LOCAL_MODELS_DIR || 'models', name);
const gemmaFile = modelFile('gemma-4-26B-A4B-it-UD-IQ4_XS.gguf');
const rpbizkitFile = modelFile('RPBizkit-Gemma4-v2-26B-A4B.Q8_0.gguf');
const qwenFile = modelFile('Qwen3-4B.Q4_K_M.gguf');
const story = {
    binding: { chatId: 'chat', characterAvatar: 'a.png', characterName: 'A', messageUid: 'uid', messageIndex: 0, swipeId: 0 },
    storyText: '她推开咖啡馆的门，伸手接过信，惊讶地抬头。',
};
const strip = {
    scene: 'Soft daylight fills a quiet cafe.',
    panels: [
        { shot: 'medium shot', visual: 'She opens the door.', motion: 'The door swings inward.', sound: 'Hinges creak.' },
        { shot: 'three-quarter portrait', visual: 'She takes the letter.', motion: 'Her fingers curl.', sound: 'Paper rustles.' },
        { shot: 'close-up', visual: 'Her eyes widen in surprise.', motion: 'She looks up.', sound: 'A soft breath.' },
    ],
};
const single = { scene: strip.scene, panels: [strip.panels[2]] };

test('comic contract accepts Gemma and RPBizkit, preserves Qwen defaults and rejects unlisted planners', () => {
    assert.deepEqual(models, [qwen, 'qwen3.5-4b', gemma, rpbizkit, 'rules']);
    assert.equal(validate('comic', story).options.plannerModel, qwen);
    for (const plannerModel of [gemma, rpbizkit]) {
        for (const layout of ['3panel', 'single']) {
            const options = { layout, plannerModel };
            assert.equal(validate('comic', { ...story, options }).options.plannerModel, plannerModel);
        }
    }
    for (const plannerModel of ['gemma4', 'rpbizkit', 'constructor', gemmaFile, rpbizkitFile, null]) {
        assert.throws(() => validate('comic', { ...story, options: { plannerModel } }), RequestError);
    }
});

function fixture(t, replies, { occupied = async () => false, failLaunch = false } = {}) {
    const events = [], calls = [];
    const launch = t.mock.fn((exe, args) => {
        events.push(args[1]);
        if (failLaunch && args[1] === gemmaFile) throw new Error('spawn failed');
        const child = new EventEmitter();
        child.pid = 1234;
        child.kill = () => setImmediate(() => {
            events.push('closed');
            child.emit('close');
        });
        return child;
    });
    const planner = new CpuPlanner({
        launch, occupied, ownsPort: pid => pid === 1234, forceStop: t.mock.fn(),
        async request(port, path, { body, signal, timeout, apiKey }) {
            calls.push({ port, path, body: structuredClone(body), signal, timeout, apiKey });
            if (path === '/health') return { status: 'ok' };
            const reply = replies.shift();
            if (reply instanceof Error) throw reply;
            const content = typeof reply === 'string' ? reply : JSON.stringify(reply);
            return { choices: [{ message: { content } }] };
        },
    });
    t.mock.method(console, 'warn', () => {});
    t.after(() => planner.stop());
    const plan = (layout = '3panel', plannerModel = gemma, signal = new AbortController().signal) =>
        planner.plan({ ...story, options: { layout, plannerModel } }, signal);
    return { planner, plan, launch, events, calls };
}

test('Gemma launches CPU-only with b12651, reuses the warm model for single and stops after six idle minutes', async t => {
    t.mock.timers.enable({ apis: ['setTimeout'] });
    const deadlines = t.mock.method(AbortSignal, 'timeout');
    const { plan, planner, launch, calls, events } = fixture(t, [strip, single]);
    const result = await plan();
    assert.equal(result.plannerUsed, gemma);
    assert.deepEqual(result.panels, strip.panels);
    const [exe, args, opts] = launch.mock.calls[0].arguments;
    assert.equal(exe, process.env.LLAMA_SERVER_BIN || 'llama-server.exe');
    assert.deepEqual(args, [
        '--model', gemmaFile, '--host', '127.0.0.1', '--port', '18119',
        '--device', 'none', '--gpu-layers', '0', '--no-kv-offload', '--no-op-offload', '--fit', 'off',
        '--ctx-size', '4096', '--parallel', '1', '--threads', '8', '--reasoning', 'off', '--no-webui', '--api-key', args.at(-1),
    ]);
    assert.deepEqual([opts.env.CUDA_VISIBLE_DEVICES, opts.stdio, opts.windowsHide], ['-1', 'ignore', true]);
    t.mock.timers.tick(359999);
    const portrait = await plan('single');
    assert.equal(portrait.plannerUsed, gemma);
    assert.deepEqual(portrait.panels, single.panels);
    assert.equal(launch.mock.callCount(), 1);
    assert.deepEqual(deadlines.mock.calls.map(c => c.arguments[0]), [150000, 150000]);
    assert.deepEqual(calls.map(c => [c.port, c.path, c.timeout, c.body?.response_format.json_schema.name]), [
        [18119, '/health', 2000, undefined], [18119, '/v1/chat/completions', 110000, 'storyboard'],
        [18119, '/health', 2000, undefined], [18119, '/v1/chat/completions', 110000, 'single_frame'],
    ]);
    t.mock.timers.tick(359999);
    await nextTurn();
    assert.equal(planner.model, gemma);
    t.mock.timers.tick(1);
    await nextTurn();
    assert.deepEqual(events, [gemmaFile, 'closed']);
    assert.equal(planner.model, qwen);
});

for (const [layout, board, invalid] of [
    ['3panel', strip, '{"scene":'],
    ['single', single, { ...single, panels: [{ ...single.panels[0], motion: 'She 抬头.' }] }],
]) {
    test('Gemma retries invalid ' + layout + ' output once on the same deadline without echoing rejected text', async t => {
        const { plan, calls, events } = fixture(t, [invalid, board]);
        const result = await plan(layout);
        assert.equal(result.plannerUsed, gemma);
        assert.deepEqual(result.panels, board.panels);
        assert.deepEqual(events, [gemmaFile]);
        assert.equal(calls.length, 3);
        assert.equal(calls[1].signal, calls[2].signal);
        assert.match(calls[2].body.messages[0].content, /Retry/);
        assert.deepEqual(calls[2].body.messages.slice(1), calls[1].body.messages.slice(1));
        assert.doesNotMatch(calls[2].body.messages[0].content, /抬头|\{"scene":/);
    });
}

test('two invalid Gemma replies switch to the original Qwen3 process with a fresh prompt and deadline', async t => {
    const deadlines = t.mock.method(AbortSignal, 'timeout');
    const { plan, calls, events, launch } = fixture(t, [{ ...strip, scene: '雨天' }, '{', strip]);
    assert.equal((await plan()).plannerUsed, qwen);
    assert.deepEqual(events, [gemmaFile, 'closed', qwenFile]);
    const [exe, args] = launch.mock.calls[1].arguments;
    assert.equal(exe, process.env.LLAMA_SERVER_BIN || 'llama-server.exe');
    assert.equal(args[args.indexOf('--threads') + 1], '12');
    assert.deepEqual(deadlines.mock.calls.map(c => c.arguments[0]), [150000, 120000]);
    assert.deepEqual(calls.filter(c => c.body).map(c => c.timeout), [110000, 110000, 90000]);
    assert.deepEqual(calls.at(-1).body, calls[1].body);
});

test('a Gemma launch failure followed by a Qwen3 request failure falls back to three rule panels', async t => {
    const { plan, events } = fixture(t, [new Error('offline')], { failLaunch: true });
    assert.deepEqual(await plan(), rules(inputsFor(story)));
    assert.deepEqual(events, [gemmaFile, qwenFile, 'closed']);
});

test('a Gemma request failure and two wrong-sized Qwen3 boards fall back to one rule frame', async t => {
    const { plan, events, calls } = fixture(t, [new Error('timeout'), strip, strip]);
    assert.deepEqual(await plan('single'), rulesSingle(inputsFor(story)));
    assert.deepEqual(events, [gemmaFile, 'closed', qwenFile, 'closed']);
    assert.equal(calls.filter(c => c.body).length, 3);
});

test('switching warm planners waits for the previous child to close in either direction', async t => {
    const { plan, events } = fixture(t, [strip, strip, strip]);
    for (const model of [qwen, gemma, qwen]) {
        assert.equal((await plan('3panel', model)).plannerUsed, model);
    }
    assert.deepEqual(events, [qwenFile, 'closed', gemmaFile, 'closed', qwenFile]);
});

test('Gemma never prompts or switches models on an unowned 18119', async t => {
    const { plan, events, calls } = fixture(t, [], { occupied: async () => true });
    assert.deepEqual(await plan(), rules(inputsFor(story)));
    assert.deepEqual(events, []);
    assert.deepEqual(calls.map(c => [c.port, c.path, c.body]), [[18119, '/health', undefined]]);
});

test('a listener appearing between Gemma and Qwen3 receives only a health check', async t => {
    const occupied = [false, true];
    const { plan, events, calls } = fixture(t, [new Error('timeout')], { occupied: async () => occupied.shift() });
    assert.deepEqual(await plan('single'), rulesSingle(inputsFor(story)));
    assert.deepEqual(events, [gemmaFile, 'closed']);
    assert.deepEqual(calls.map(c => c.path), ['/health', '/v1/chat/completions', '/health']);
    assert.equal(calls.at(-1).body, undefined);
});

test('cancelling a Gemma request stops the owned process without trying Qwen3', async t => {
    const controller = new AbortController();
    const { plan, events, planner } = fixture(t, []);
    planner.request = async (port, path, { signal }) => {
        if (path === '/health') return { status: 'ok' };
        controller.abort();
        signal.throwIfAborted();
    };
    await assert.rejects(plan('3panel', gemma, controller.signal), { name: 'AbortError' });
    assert.deepEqual(events, [gemmaFile, 'closed']);
});

test('RPBizkit Q8 launches CPU-only with b12651 and reuses the warm model across layouts', async t => {
    const deadlines = t.mock.method(AbortSignal, 'timeout');
    const { plan, launch, calls, events } = fixture(t, [strip, single]);
    const board = await plan('3panel', rpbizkit);
    assert.equal(board.plannerUsed, rpbizkit);
    assert.deepEqual(board.panels, strip.panels);
    const [exe, args, opts] = launch.mock.calls[0].arguments;
    assert.equal(exe, process.env.LLAMA_SERVER_BIN || 'llama-server.exe');
    assert.deepEqual(args, [
        '--model', rpbizkitFile, '--host', '127.0.0.1', '--port', '18119',
        '--device', 'none', '--gpu-layers', '0', '--no-kv-offload', '--no-op-offload', '--fit', 'off',
        '--ctx-size', '4096', '--parallel', '1', '--threads', '8', '--reasoning', 'off', '--no-webui', '--api-key', args.at(-1),
    ]);
    assert.deepEqual([opts.env.CUDA_VISIBLE_DEVICES, opts.stdio, opts.windowsHide], ['-1', 'ignore', true]);
    const portrait = await plan('single', rpbizkit);
    assert.equal(portrait.plannerUsed, rpbizkit);
    assert.deepEqual(portrait.panels, single.panels);
    assert.equal(launch.mock.callCount(), 1);
    assert.deepEqual(events, [rpbizkitFile]);
    assert.deepEqual(deadlines.mock.calls.map(c => c.arguments[0]), [165000, 165000]);
    assert.deepEqual(calls.filter(c => c.body).map(c => [c.timeout, c.body.response_format.json_schema.name]), [
        [120000, 'storyboard'], [120000, 'single_frame'],
    ]);
});

test('RPBizkit Q8 falls back in order: Gemma4 -> Qwen3 -> rules', async t => {
    const deadlines = t.mock.method(AbortSignal, 'timeout');
    const { plan, calls, events } = fixture(t, ['{', '{', new Error('gemma timeout'), strip]);
    const result = await plan('3panel', rpbizkit);
    assert.equal(result.plannerUsed, qwen);
    assert.deepEqual(events, [rpbizkitFile, 'closed', gemmaFile, 'closed', qwenFile]);
    assert.deepEqual(deadlines.mock.calls.map(c => c.arguments[0]), [165000, 150000, 120000]);
    assert.deepEqual(calls.filter(c => c.body).map(c => c.timeout), [120000, 120000, 110000, 90000]);

    const fullFallback = fixture(t, [new Error('rp fail'), new Error('gemma fail'), new Error('qwen fail')]);
    assert.deepEqual(await fullFallback.plan('single', rpbizkit), rulesSingle(inputsFor(story)));
    assert.deepEqual(fullFallback.events, [rpbizkitFile, 'closed', gemmaFile, 'closed', qwenFile, 'closed']);
});

test('RPBizkit Q8 stops on unowned 18119 or user abort without trying fallbacks', async t => {
    const unowned = fixture(t, [], { occupied: async () => true });
    assert.deepEqual(await unowned.plan('3panel', rpbizkit), rules(inputsFor(story)));
    assert.deepEqual(unowned.events, []);

    const controller = new AbortController();
    const aborted = fixture(t, []);
    aborted.planner.request = async (port, path, { signal }) => {
        if (path === '/health') return { status: 'ok' };
        controller.abort();
        signal.throwIfAborted();
    };
    await assert.rejects(aborted.plan('3panel', rpbizkit, controller.signal), { name: 'AbortError' });
    assert.deepEqual(aborted.events, [rpbizkitFile, 'closed']);
});

test('each launch has a unique credential used only by its completions', async t => {
    const { plan, calls, launch } = fixture(t, [strip, strip]);
    await plan();
    await plan('3panel', qwen);
    const keys = launch.mock.calls.map(({ arguments: [, args] }) => {
        assert.equal(args.at(-2), '--api-key');
        return args.at(-1);
    });
    assert.match(keys[0], /^[a-f0-9]{64}$/);
    assert.notEqual(keys[0], keys[1]);
    assert.deepEqual(calls.map(c => c.apiKey), [undefined, keys[0], undefined, keys[1]]);
});

for (const failure of ['health', 'completion', 'retry', 'probe error']) {
    test('no story reaches a listener with unverified ownership at ' + failure, async t => {
        const { planner, plan, events, calls } = fixture(t, ['{', strip]);
        let checks = 0;
        planner.ownsPort = () => {
            if (failure === 'probe error') throw new Error('unavailable');
            return ++checks < { health: 1, completion: 2, retry: 3 }[failure];
        };
        assert.equal((await plan()).plannerUsed, 'rules');
        assert.deepEqual(events, [gemmaFile, 'closed']);
        assert.equal(calls.filter(c => c.body).length, failure === 'retry' ? 1 : 0);
    });
}

for (const failure of ['false', 'error', 'timeout']) {
    test('bounded stop retains the owned handle until close after kill ' + failure, async t => {
        t.mock.timers.enable({ apis: ['setTimeout'] });
        const { planner, plan } = fixture(t, [strip]);
        await plan();
        const owned = planner.instance;
        owned.process.kill = () => {
            if (failure === 'error') owned.process.emit('error', new Error('failed'));
            return failure !== 'false';
        };
        const stopping = planner.stop();
        assert.equal(planner.instance, owned);
        if (failure === 'timeout') {
            t.mock.timers.tick(2000);
            await nextTurn();
        }
        assert.deepEqual(planner.forceStop.mock.calls.map(c => c.arguments), [[1234, 2000]]);
        t.mock.timers.tick(2000);
        assert.equal(await stopping, false);
        assert.equal(planner.instance, owned);
        owned.process.emit('close');
        assert.equal(planner.instance, null);
    });
}

test('spawn error without a PID never triggers process-tree termination', async t => {
    const { planner, plan } = fixture(t, []);
    planner.launch = () => {
        const child = new EventEmitter();
        queueMicrotask(() => child.emit('error', new Error('spawn')));
        return child;
    };
    assert.equal((await plan()).plannerUsed, 'rules');
    assert.equal(planner.instance, null);
    assert.equal(planner.forceStop.mock.callCount(), 0);
});
