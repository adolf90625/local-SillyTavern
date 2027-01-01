import vm from 'node:vm';
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { quietRoute } from '../../extensions/local-story/route.js';

const source = readFileSync(new URL('../../extensions/local-story/index.js', import.meta.url), 'utf8')
    .replace(/^import .*$/mg, '');
function setup(port = 8098) {
    const url = 'http://127.0.0.1:' + port + '/v1';
    const profile = { id: 1, 'api-url': url, 'custom-connection': { settings: { custom_url: url } } };
    const c = {
        mainApi: 'openai', onlineStatus: 'valid', calls: 0, saved: 0,
        chatCompletionSettings: { chat_completion_source: 'custom', custom_url: url },
        extensionSettings: { connectionManager: { profiles: [profile], selectedProfile: 1 } },
        chat: [{ name: 'A', mes: 'Five oranges.', swipe_id: 0 }], characters: [{ avatar: 'A' }],
        characterId: 0, chatMetadata: {}, getCurrentChatId: () => 'chat', t: s => s[0],
        setExtensionPrompt() {}, eventSource: { on() {} }, eventTypes: {},
        async generateRaw() { c.calls++; return 'Five'; },
        async saveMetadata() { c.saved++; },
    };
    const fields = {};
    const elem = () => ({
        value: '', textContent: '', querySelector: q => fields[q] ??= elem(),
        querySelectorAll: () => [], append() {}, addEventListener() {}, setAttribute() {},
    });
    const box = {
        quietRoute, document: { createElement: elem, body: elem(), querySelector: elem },
        SillyTavern: { getContext: () => c }, isGenerating: () => false,
    };
    vm.runInNewContext(source + '\nglobalThis.askMode=ask;globalThis.show=refresh;', box);
    box.show();
    return { box, fields, c, profile };
}
for (const port of [8095, 8096, 8097, 8098, 8099, 18098]) test('quiet request routing ' + port, async () => {
    const { box, c } = setup(port);
    for (const mode of ['paths', 'cast', 'proof', 'clues']) await box.askMode(mode);
    assert.equal(c.calls, [8095, 8096, 8097, 8098].includes(port) ? 4 : 0);
});
test('mismatched connections and proxies still refuse quiet requests', async () => {
    const { box, c, profile } = setup();
    profile['api-url'] = 'http://127.0.0.1:8095/v1';
    await box.askMode('proof');
    profile['api-url'] = c.chatCompletionSettings.custom_url;
    c.chatCompletionSettings.reverse_proxy = 'https://remote.example';
    await box.askMode('cast');
    assert.equal(c.calls, 0);
});
for (const [name, change] of Object.entries({
    swipe: c => c.chat[0].swipe_id++,
    edit: c => { c.chat[0].mes = 'Two oranges.'; },
    append: c => c.chat.push({ name: 'B', mes: 'Next.' }),
    chat: c => { c.getCurrentChatId = () => 'other'; },
    group: c => { c.groupId = 'g'; },
})) test('discard in-flight result after ' + name, async () => {
    const { box, fields, c } = setup();
    let resolve;
    c.generateRaw = () => new Promise(done => { resolve = done; });
    const pending = box.askMode('cast');
    change(c);
    resolve('Five');
    await pending;
    fields['#lsUse'].onclick();
    assert.equal(fields['#lsFacts'].value, '');
    assert.equal(fields['#lsResult'].value, '');
    assert.equal(c.saved, 0);
});
test('changing swipe after using a suggestion restores the preexisting draft before save', async () => {
    const { box, fields, c } = setup();
    fields['#lsFacts'].value = 'My notes';
    await box.askMode('cast');
    fields['#lsUse'].onclick();
    assert.equal(fields['#lsFacts'].value, 'Five');
    c.chat[0].swipe_id++;
    await fields['#lsSave'].onclick();
    assert.equal(fields['#lsFacts'].value, 'My notes');
    assert.equal(c.saved, 0);
});
test('preserve manually edited notes and allow a fresh result to be saved explicitly', async () => {
    const { box, fields, c } = setup();
    await box.askMode('cast');
    fields['#lsUse'].onclick();
    fields['#lsFacts'].value = 'Personal note';
    fields['#lsFacts'].oninput();
    c.chat[0].mes = 'Revised';
    box.show();
    assert.equal(fields['#lsFacts'].value, 'Personal note');
    await box.askMode('cast');
    fields['#lsUse'].onclick();
    await fields['#lsSave'].onclick();
    assert.equal(c.saved, 1);
    assert.equal(c.chatMetadata.localStory.facts, 'Five');
});

test('failed save restores metadata and keeps draft provenance until a new swipe', async () => {
    const { c, box, fields } = setup();
    c.chatMetadata.localStory = { facts: 'Before' };
    fields['#lsFacts'].value = 'Existing draft';
    await box.askMode('cast');
    fields['#lsUse'].onclick();
    let reject;
    c.saveMetadata = () => new Promise((_, fail) => { c.saved++; reject = fail; });
    const pending = fields['#lsSave'].onclick();
    await fields['#lsSave'].onclick();
    assert.equal(c.saved, 1);
    reject(new Error('failed'));
    await pending;
    assert.equal(c.chatMetadata.localStory.facts, 'Before');
    assert.equal(fields['#lsFacts'].value, 'Five');
    c.chat[0].swipe_id++;
    await fields['#lsSave'].onclick();
    assert.equal(c.saved, 1);
    assert.equal(fields['#lsFacts'].value, 'Existing draft');
    assert.equal(fields['#lsSave'].disabled, false);
});
