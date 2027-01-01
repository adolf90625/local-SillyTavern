import { worldInfoCache } from '/scripts/world-info.js';
import { owner, tracked, protectScan, updateBook } from './entries.js';

const key = 'world-switches';
const ctx = () => SillyTavern.getContext();
const books = () => tracked(ctx().extensionSettings[key], ctx().getWorldInfoNames());
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const t = text => ctx().translate(text);
const pending = new Set();
let previous, panel;
let epoch = 0;
let active = false;
let busy = false;
let queue = Promise.resolve();

async function api(action, name, data) {
    const res = await fetch('/api/worldinfo/' + action, {
        method: 'POST', headers: ctx().getRequestHeaders(), cache: 'no-store', redirect: 'error',
        body: JSON.stringify({ name, data }), signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) throw new Error('World Info HTTP ' + res.status);
    const result = await res.json();
    if (action === 'get' ? !result?.entries : !result?.ok) throw new Error('World Info operation failed');
    return result;
}

function enqueue(names, enabled, target = null) {
    const version = ++epoch;
    busy = true;
    for (const name of names) pending.add(name);
    render();
    const current = () => active && version === epoch;
    queue = queue.catch(() => {}).then(async () => {
        for (const name of names) {
            if (!current()) return;
            try {
                await updateBook({
                    name, enabled, api, cache: worldInfoCache, wait, current,
                    async refresh(book, value) {
                        const c = ctx();
                        await c.reloadWorldInfoEditor(book, false);
                        await c.eventSource.emit(c.eventTypes.WORLDINFO_UPDATED, book, value);
                    },
                });
                if (current()) pending.delete(name);
            } catch {
                if (current()) toastr.warning(t('World Info save failed. Review edits and retry.'));
            }
        }
        if (target && current() && !pending.size) ctx().accountStorage.setItem(key, target);
    }).finally(() => {
        if (current()) {
            busy = false;
            render();
        }
    });
    return queue;
}

function changed() {
    const next = owner(ctx());
    if (!active || !next || next === previous) return;
    const old = previous;
    previous = next;
    if (old && books().length) return enqueue(books(), false, next);
    ctx().accountStorage.setItem(key, next);
}

function scan(lore) {
    if (!active) return;
    const next = owner(ctx());
    const names = next && previous && next !== previous ? new Set(books()) : pending;
    protectScan(lore, names);
}

function render() {
    if (!panel) return;
    const c = ctx();
    const enabled = books();
    const select = document.createElement('select');
    select.multiple = true;
    select.size = 5;
    select.disabled = busy;
    select.className = 'text_pole';
    select.setAttribute('aria-label', t('Books to reset on character change'));
    for (const name of c.getWorldInfoNames()) select.add(new Option(name, name, false, enabled.includes(name)));
    const label = document.createElement('label');
    label.textContent = t('Books to reset on character change');
    label.append(select);
    const note = document.createElement('div');
    note.textContent = t('Changes are saved to the selected books. Back up first.');
    panel.replaceChildren(label, note);
    select.onchange = () => {
        const selected = [...select.selectedOptions].map(o => o.value);
        c.extensionSettings[key] = selected;
        c.saveSettingsDebounced();
        for (const name of pending) if (!selected.includes(name)) pending.delete(name);
        render();
    };
    function row(title, names) {
        const line = document.createElement('div');
        line.className = 'flex-container alignItemsCenter';
        const caption = document.createElement('span');
        caption.textContent = title;
        line.append(caption);
        for (const on of [true, false]) {
            const button = document.createElement('button');
            button.className = 'menu_button menu_button_icon';
            button.type = 'button';
            button.disabled = busy;
            button.textContent = t(on ? 'Enable all entries' : 'Disable all entries');
            button.onclick = () => { if (!busy) void enqueue(names, on); };
            line.append(button);
        }
        panel.append(line);
    }
    if (enabled.length) row(t('Selected books'), enabled);
    for (const name of enabled) row((pending.has(name) ? '⚠ ' : '') + name, [name]);
}

function mount() {
    if (!active) return;
    changed();
    if (panel) return;
    const top = document.getElementById('wiTopBlock');
    if (!top) return;
    const details = document.createElement('details');
    details.id = key;
    const title = document.createElement('summary');
    title.textContent = t('World Info entry switches');
    panel = document.createElement('div');
    details.append(title, panel);
    details.ontoggle = render;
    top.after(details);
    render();
}

export function onActivate() {
    if (active) return;
    active = true;
    const c = ctx();
    previous = c.accountStorage.getItem(key);
    c.eventSource.makeFirst(c.eventTypes.WORLDINFO_ENTRIES_LOADED, scan);
    c.eventSource.makeFirst(c.eventTypes.CHAT_CHANGED, changed);
    c.eventSource.on(c.eventTypes.APP_READY, mount);
}

export function onDisable() {
    active = false;
    epoch++;
    busy = false;
    pending.clear();
    const c = ctx();
    c.eventSource.removeListener(c.eventTypes.WORLDINFO_ENTRIES_LOADED, scan);
    c.eventSource.removeListener(c.eventTypes.CHAT_CHANGED, changed);
    c.eventSource.removeListener(c.eventTypes.APP_READY, mount);
    c.accountStorage.removeItem(key);
    document.getElementById(key)?.remove();
    panel = undefined;
}
