import assert from 'node:assert/strict';
import { test } from 'node:test';
import { mkdtempSync, writeFileSync, rmSync, readFileSync, existsSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { operate } from '../../plugins/world-switches/index.mjs';
import { createSwitchQueue, updateBook } from '../../extensions/world-switches/entries.js';

function files(t) {
    const dir = mkdtempSync(path.join(tmpdir(), 'toggle-'));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const name = 'Test book';
    const file = path.join(dir, name + '.json');
    const save = data => writeFileSync(file, JSON.stringify(data));
    const read = () => JSON.parse(readFileSync(file));
    const snapshot = () => operate(dir, { name }, false).body;
    const change = (revision, enabled) => operate(dir, { name, revision, enabled, data: { entries: {} } }, true);
    save({ entries: { 1: { uid: 1, disable: false, content: 'first', other: [2] } },
        originalData: { entries: [{ enabled: true, content: 'keep' }] }, metadata: { count: 3 } });
    return { save, read, snapshot, change, dir, file };
}

test('a stale switch cannot revert a concurrent native edit or resurrect a deleted book', t => {
    const { read, save, snapshot, change, file } = files(t);
    const a = snapshot();
    const b = read();
    b.entries[1].content = 'second';
    save(b);
    assert.equal(change(a.revision, false).status, 409);
    assert.deepEqual(read(), b);
    const latest = snapshot();
    unlinkSync(file);
    assert.equal(change(latest.revision, false).status, 404);
    assert.ok(!existsSync(file));
});

test('only toggle flags change, repeated patches are idempotent, stale replay fails', t => {
    const { read, snapshot, change } = files(t);
    const a = snapshot();
    const first = change(a.revision, false);
    assert.equal(first.status, 200);
    const expected = a.data;
    expected.entries[1].disable = true;
    expected.originalData.entries[0].enabled = false;
    assert.deepEqual(read(), expected);
    assert.equal(change(a.revision, true).status, 409);
    assert.equal(change(first.body.revision, false).body.changed, false);
    assert.deepEqual(read(), expected);
});

test('refuse incomplete input and invalid entries without changing any bytes', t => {
    const { dir, snapshot, change, file, save } = files(t);
    const original = readFileSync(file);
    assert.equal(operate(dir, { name: '../other' }, false).status, 400);
    assert.equal(change(null, true).status, 400);
    assert.equal(change(snapshot().revision, 'true').status, 400);
    assert.deepEqual(readFileSync(file), original);
    save({ entries: { 1: { disable: false }, 2: 'invalid' } });
    const bytes = readFileSync(file);
    assert.equal(change(snapshot().revision, true).status, 422);
    assert.deepEqual(readFileSync(file), bytes);
});

test('an edit made in the local editor during the request survives both reads', async t => {
    const { read, snapshot, change } = files(t);
    const cache = new Map([['demo', read()]]);
    const api = async (action, name, patch) => {
        if (action === 'snapshot') return snapshot();
        cache.get(name).entries[1].content = 'unsaved';
        return change(patch.revision, patch.enabled).body;
    };
    await assert.rejects(updateBook({ name: 'demo', enabled: false, current: () => true, api, cache,
        refresh: assert.fail, wait: assert.fail }), /conflict/);
    assert.equal(cache.get('demo').entries[1].content, 'unsaved');
});

function fixture() {
    const state = { owner: 'a', fail: true, calls: 0, names: ['one', 'two'] };
    const queue = createSwitchQueue({
        initial: state.owner, names: () => state.names, remember: id => { state.owner = id; },
        draw() {}, warn() {},
        async apply(name) {
            state.calls++;
            if (state.fail && name === 'two') throw new Error('offline');
        },
    });
    const scan = id => {
        const lore = { globalLore: ['one', 'two', 'untracked'].map(world => ({ world, disable: false })) };
        queue.scan(lore, id);
        return lore.globalLore.map(e => e.disable);
    };
    return { state, queue, scan };
}

for (const enabled of [true, false]) test('manual failure preserves scan state, enabled=' + enabled, async () => {
    const { queue, scan, state } = fixture();
    await queue.enqueue(state.names, enabled);
    assert.ok(queue.failed.has('two'));
    assert.deepEqual(scan('a'), [false, false, false]);
    state.fail = false;
    assert.deepEqual(scan('a'), [false, false, false]);
    await queue.enqueue(['two'], enabled);
    assert.equal(queue.failed.size, 0);
});
test('failed reset remains isolated until retry and remembers the new character', async () => {
    const { queue, scan, state } = fixture();
    assert.deepEqual(scan('b'), [true, true, false]);
    await queue.changed('b');
    assert.equal(state.owner, 'a');
    assert.deepEqual(scan('b'), [false, true, false]);
    await queue.enqueue(['one'], true);
    assert.equal(state.owner, 'a');
    state.fail = false;
    await queue.enqueue(['two'], false);
    await queue.enqueue(state.names, true);
    assert.equal(state.owner, 'b');
    assert.deepEqual(scan('b'), [false, false, false]);
    const count = state.calls;
    await queue.changed('b');
    assert.equal(state.calls, count);
});
test('a newer switch supersedes an older one and releases unselected books', async () => {
    const { queue, state, scan } = fixture();
    await Promise.all([queue.changed('b'), queue.changed('c')]);
    assert.equal(state.calls, 2);
    state.names = ['one'];
    queue.reconcile();
    assert.equal(state.owner, 'c');
    assert.deepEqual(scan('c'), [false, false, false]);
});

test('a pending native save can finish even when the editor reverted to the old text', async () => {
    const steps = [];
    const queue = createSwitchQueue({
        names: () => ['one', 'two'], draw() {}, warn: assert.fail,
        async settle() { await Promise.resolve(); steps.push('editor save'); },
        async apply(name) { steps.push(name); },
    });
    await queue.enqueue(['one', 'two'], false);
    assert.deepEqual(steps, ['editor save', 'one', 'two']);
});
