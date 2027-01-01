import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { owner, tracked, protectScan, setEntries, updateBook } from '../../extensions/world-switches/entries.js';
import { applyTicket, matches, requested, resolveProfile } from '../../extensions/local-profile-switch/index.js';

const read = path => JSON.parse(readFileSync(new URL('../../' + path, import.meta.url)));
const routes = read('extensions/local-profile-switch/routes.json');
const ticket = () => ({ route: 'daily', id: 'e'.repeat(32), run: 'b'.repeat(32), until: Math.floor(Date.now() / 1000) + 120 });
function fixture(route = routes.daily) {
    const preset = read('presets/' + route.name + '.json');
    const profile = {
        mode: 'cc', api: 'custom', id: 'example', name: route.name, preset: route.name, model: route.model,
        'api-url': preset.custom_url,
        'custom-connection': { version: 1, settings: { ...preset }, provider: null, credential: { mode: 'none' } },
    };
    const manager = { profiles: [profile], selectedProfile: profile.id };
    const ctx = {
        mainApi: 'openai', getPresetManager: () => ({ getCompletionPresetByName: () => preset }),
        extensionSettings: { connectionManager: manager }, isGenerating: () => false,
        accountStorage: { getItem: () => ctx.last, setItem: (_, id) => { ctx.last = id; } },
        chatCompletionSettings: { ...preset, preset_settings_openai: profile.name },
    };
    return { preset, profile, ctx, manager };
}

for (const [id, route] of Object.entries(routes)) test('route matches standalone local preset ' + id, () => {
    const { ctx, preset, profile } = fixture(route);
    assert.equal(requested({ ...ticket(), route: id }, routes), route);
    assert.equal(resolveProfile(ctx, route), profile);
    assert.ok(matches(ctx, route, profile));
    assert.ok(route.limit > 0 && route.limit < route.context);
    assert.equal(preset.custom_url, 'http://127.0.0.1:' + route.port + '/v1');
    assert.equal(preset.reverse_proxy, '');
    assert.ok(!Object.keys(preset).some(key => /secret|credential|api_key|password/i.test(key)));
});

test('target starts empty and rejects replay, expiry, malformed and unknown requests', () => {
    assert.deepEqual(read('extensions/local-profile-switch/target.json'), {});
    const t = ticket();
    assert.equal(requested(t, routes, t.id), undefined);
    for (const patch of [{ route: 'constructor' }, { route: 'daily | other' }, { run: '' }, { id: 0 },
        { until: 0 }, { until: t.until + 60 }]) assert.equal(requested({ ...t, ...patch }, routes), undefined);
    assert.equal(requested(t, { daily: { ...routes.daily, name: 'Qwen4 Daily | other' } }), undefined);
});

for (const [reason, alter] of Object.entries({
    duplicate: f => f.manager.profiles.push(f.profile),
    endpoint: f => { f.profile['api-url'] += '/v1'; },
    provider: f => { f.profile['custom-connection'].provider = {}; },
    credential: f => { f.profile['custom-connection'].credential.mode = 'reference'; },
    headers: f => { f.profile['custom-connection'].settings.custom_include_headers = 'extra'; },
    proxy: f => { f.preset.reverse_proxy = 'https://remote.example'; },
    limit: f => { f.preset.openai_max_tokens++; },
    stream: f => { f.preset.stream_openai = false; },
    context: f => { f.preset.openai_max_context--; },
})) test('refuse mismatched ' + reason, () => {
    const f = fixture();
    alter(f);
    assert.throws(() => resolveProfile(f.ctx, routes.daily));
});

test('only apply once, when visible and idle, and verify the selected profile', async () => {
    const { ctx, manager } = fixture();
    let called = 0;
    manager.selectedProfile = null;
    ctx.executeSlashCommandsWithOptions = async command => {
        called++;
        assert.equal(command, '/profile await=true timeout=0 Qwen4 Daily 1M');
        manager.selectedProfile = 'example';
    };
    const run = visible => applyTicket(() => ctx, ticket, routes, () => visible);
    await run(false);
    ctx.isGenerating = () => true;
    await run(true);
    assert.equal(called, 0);
    ctx.isGenerating = () => false;
    await run(true);
    assert.equal(ctx.last, ticket().id);
    manager.selectedProfile = null;
    await run(true);
    assert.equal(called, 1);
});

test('do not acknowledge a replaced ticket or failed profile change', async () => {
    const { ctx, manager } = fixture();
    let reads = 0;
    await applyTicket(() => ctx, () => (++reads === 1 ? ticket() : {}), routes, () => true);
    assert.equal(ctx.last, undefined);
    manager.selectedProfile = null;
    ctx.executeSlashCommandsWithOptions = async () => {};
    await assert.rejects(applyTicket(() => ctx, ticket, routes, () => true));
    assert.equal(ctx.last, undefined);
});

const book = () => ({ entries: { 0: { disable: false, content: 'A' } }, originalData: { entries: [{ enabled: true }] } });
test('no books by default, filter missing and duplicate names', () => {
    assert.deepEqual(tracked(undefined, ['A']), []);
    assert.deepEqual(tracked(['A', 'B', 'B'], ['B', 'C']), ['B']);
    assert.equal(owner({ characterId: 0, characters: [{ avatar: 'first' }] }), 'card/first');
    assert.equal(owner({ groupId: 0 }), 'group/0');
    assert.equal(owner({}), null);
});
test('batch updates mirror embedded entry switches and preserve text', () => {
    const data = book();
    assert.ok(setEntries(data, false));
    assert.equal(data.entries[0].disable, true);
    assert.equal(data.originalData.entries[0].enabled, false);
    assert.equal(setEntries(data, false), false);
    setEntries(data, true);
    assert.deepEqual(data, book());
});
test('pending switches block only tracked entries in all four lore sources', () => {
    for (const key of ['globalLore', 'characterLore', 'chatLore', 'personaLore']) {
        const rows = [{ world: 'A' }, { world: 'B' }];
        protectScan({ [key]: rows }, new Set(['B']));
        assert.deepEqual(rows, [{ world: 'A' }, { world: 'B', disable: true }]);
    }
});
function setup() {
    const state = { disk: book(), writes: 0, refreshed: 0 };
    const options = {
        name: 'A', enabled: false, wait: async () => {}, current: () => true, cache: new Map([['A', book()]]),
        refresh: () => { state.refreshed++; },
        api: async (op, name, data) => {
            assert.equal(name, 'A');
            if (op === 'apply') {
                assert.deepEqual(Object.keys(data).sort(), ['enabled', 'revision']);
                if (data.revision !== JSON.stringify(state.disk)) throw new Error('Concurrent edit');
                state.writes++;
                setEntries(state.disk, data.enabled);
            }
            return { data: structuredClone(state.disk), revision: JSON.stringify(state.disk) };
        },
    };
    return { state, options };
}
test('one write and one cache refresh, no repeated settlement', async () => {
    const { options, state } = setup();
    await updateBook(options);
    await updateBook(options);
    assert.equal(state.writes, 1);
    assert.equal(state.refreshed, 1);
    assert.equal(options.cache.get('A').entries[0].disable, true);
});
test('cancel obsolete batches even when a read is pending', async () => {
    const { options, state } = setup();
    options.current = () => false;
    await updateBook(options);
    assert.equal(state.writes, 0);
});
test('preserve outstanding editor changes and refuse a second device change', async () => {
    const { state, options } = setup();
    options.cache.get('A').entries[0].content = 'local';
    await assert.rejects(updateBook(options), /Unsaved/);
    const { api } = options;
    options.cache.clear();
    let reads = 0;
    options.api = (...args) => {
        if (++reads === 2) state.disk.entries[0].content = 'other';
        return api(...args);
    };
    await assert.rejects(updateBook(options), /Concurrent/);
    assert.equal(state.writes, 0);
});
test('failed write verification cannot replace the cache', async () => {
    const { options, state } = setup();
    options.api = () => ({ data: book(), revision: 'stable' });
    await assert.rejects(updateBook(options), /conflict/);
    assert.deepEqual(options.cache.get('A'), book());
    assert.equal(state.refreshed, 0);
});
