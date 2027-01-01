import assert from 'node:assert/strict';
import test from 'node:test';
import { projection } from '../settings-order.js';
import { blockRegeneration, isRegenerateCommand } from '../regenerate.js';
import { quietRoute } from '../../local-story/route.js';
import { TARGET, MODEL } from '../contract.js';

const direct = 'http://127.0.0.1:8097/v1';
const cloud = 'https://your-openai-compatible-provider.example/v1';
function context(url, saved = url) {
    return {
        mainApi: 'openai',
        chatCompletionSettings: { chat_completion_source: 'custom', custom_url: url, custom_model: MODEL },
        extensionSettings: { connectionManager: { selectedProfile: 'p', profiles: [
            { name: '主机', id: 'p', 'custom-connection': { settings: { custom_url: saved } } },
            { name: '备用', id: 'b', 'api-url': direct },
        ] } },
    };
}

test('projection follows unique IDs without mutating the original or retaining secrets', () => {
    const c = context(direct, TARGET);
    const manager = c.extensionSettings.connectionManager;
    manager.profiles[0]['secret-id'] = 'unused-reference';
    const project = () => projection(c.mainApi, c.chatCompletionSettings, manager);
    const first = project();
    assert.equal(first.inconsistent, true);
    assert.equal(first.index, 1);
    assert.equal(manager.profiles[0].id, 'p');
    assert.doesNotMatch(first.key, /unused-reference|主机/);
    manager.profiles.reverse();
    assert.deepEqual(project(), first);
    c.chatCompletionSettings.custom_url = TARGET;
    assert.equal(project().inconsistent, false);
});

test('regenerate is stopped before deletion for both live and transitioning Guard routes', () => {
    for (const c of [context(TARGET), context(direct, TARGET), context(TARGET, direct)]) {
        const actions = [];
        assert.equal(blockRegeneration({ preventDefault: () => actions.push('cancel'),
            stopImmediatePropagation: () => actions.push('stop') }, c), true);
        assert.deepEqual(actions, ['cancel', 'stop']);
        assert.equal(quietRoute(c), 'guarded');
    }
    for (const route of [direct, cloud]) assert.equal(blockRegeneration({}, context(route)), false);
    assert.ok(isRegenerateCommand(' /regen | next'));
    assert.ok(isRegenerateCommand('/regenerate'));
    assert.ok(!isRegenerateCommand('/regeneration'));
});

test('quiet requests require a consistent local direct profile', () => {
    assert.equal(quietRoute(context(direct)), 'direct');
    for (const c of [context(cloud), context(direct, cloud), context(direct + '.example')]) {
        assert.equal(quietRoute(c), 'unavailable');
    }
    const c = context(direct);
    c.chatCompletionSettings.reverse_proxy = cloud;
    assert.equal(quietRoute(c), 'unavailable');
});

test('renaming and permuting equal display names leave all identities stable', () => {
    const c = context(TARGET);
    const m = c.extensionSettings.connectionManager;
    const get = () => projection(c.mainApi, c.chatCompletionSettings, m);
    const a = get();
    m.profiles[0].name = m.profiles[1].name;
    m.profiles.reverse();
    assert.deepEqual(get(), a);
    m.profiles[0].name = 'Another name';
    assert.deepEqual(get(), a);
    m.selectedProfile = 'b';
    assert.notEqual(get().key, a.key);
});

test('either connection representation changing independently invalidates the confirmation', () => {
    for (const nested of [true, false]) for (const model of [false, true]) {
        const c = context(TARGET);
        const m = c.extensionSettings.connectionManager;
        const profile = m.profiles[0];
        const snapshot = profile['custom-connection'].settings;
        profile['api-url'] = TARGET;
        profile.model = snapshot.custom_model = MODEL;
        const get = () => projection(c.mainApi, c.chatCompletionSettings, m);
        const a = get();
        assert.equal(a.inconsistent, false);
        if (nested) snapshot[model ? 'custom_model' : 'custom_url'] = model ? 'other' : direct;
        else profile[model ? 'model' : 'api-url'] = model ? 'other' : direct;
        assert.notEqual(get().key, a.key);
        assert.equal(get().inconsistent, true);
    }
});

test('duplicate selected IDs cannot turn the guard off by swapping the two rows', () => {
    const c = context(direct, TARGET);
    const m = c.extensionSettings.connectionManager;
    m.profiles[1].id = m.selectedProfile;
    const get = () => projection(c.mainApi, c.chatCompletionSettings, m);
    const a = get();
    assert.equal(a.inconsistent, true);
    m.profiles.reverse();
    assert.equal(get().inconsistent, true);
    assert.notEqual(get().key, a.key);
    assert.equal(blockRegeneration({ preventDefault() {}, stopImmediatePropagation() {} }, c), true);
});
