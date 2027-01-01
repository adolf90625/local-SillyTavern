import { worldInfoCache } from '/scripts/world-info.js';
import { owner, tracked, createSwitchQueue, switchApi, updateBook } from './entries.js';

const key = 'world-switches';
const ctx = () => SillyTavern.getContext();
const books = () => tracked(ctx().extensionSettings[key], ctx().getWorldInfoNames());
const wait = ms => new Promise(resolve => setTimeout(resolve, ms));
const t = text => ctx().translate(text);
let panel, queue;
let active = false;

function setupQueue() {
    return createSwitchQueue({
        initial: ctx().accountStorage.getItem(key),
        names: books,
        settle: batch => batch.some(name => worldInfoCache.has(name)) ? wait(1200) : undefined,
        remember: id => ctx().accountStorage.setItem(key, id),
        draw: render,
        warn(error, automatic) {
            console.warn('[world-switches]', error.message);
            toastr.warning(t(automatic
                ? 'Reset incomplete. Affected books are paused. Check the server plugin and retry.'
                : 'Could not confirm changes. Check the server plugin and pending edits, then retry.'));
        },
        async apply(name, enabled, current) {
            return updateBook({
                name, enabled, current, wait, cache: worldInfoCache,
                api: (...args) => switchApi(ctx(), ...args),
                async refresh(book, value) {
                    const c = ctx();
                    await c.reloadWorldInfoEditor(book, false);
                    await c.eventSource.emit(c.eventTypes.WORLDINFO_UPDATED, book, value);
                },
            });
        },
    });
}

function changed() {
    if (active) return queue.changed(owner(ctx()));
}

function scan(lore) {
    if (active) queue.scan(lore, owner(ctx()));
}

function render() {
    if (!panel) return;
    const c = ctx();
    const enabled = books();
    const select = document.createElement('select');
    select.multiple = true;
    select.size = 5;
    select.disabled = queue.busy;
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
        queue.reconcile();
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
            button.disabled = queue.busy;
            button.textContent = t(on ? 'Enable all entries' : 'Disable all entries');
            button.onclick = () => { if (!queue.busy) void queue.enqueue(names, on); };
            line.append(button);
        }
        panel.append(line);
    }
    if (enabled.length) row(t('Selected books'), enabled);
    for (const name of enabled) row((queue.blocked.has(name) ? '⏸ ' : queue.failed.has(name) ? '⚠ ' : '') + name, [name]);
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
    queue = setupQueue();
    c.eventSource.makeFirst(c.eventTypes.WORLDINFO_ENTRIES_LOADED, scan);
    c.eventSource.makeFirst(c.eventTypes.CHAT_CHANGED, changed);
    c.eventSource.on(c.eventTypes.APP_READY, mount);
}

export function onDisable() {
    active = false;
    queue?.dispose();
    const c = ctx();
    c.eventSource.removeListener(c.eventTypes.WORLDINFO_ENTRIES_LOADED, scan);
    c.eventSource.removeListener(c.eventTypes.CHAT_CHANGED, changed);
    c.eventSource.removeListener(c.eventTypes.APP_READY, mount);
    c.accountStorage.removeItem(key);
    document.getElementById(key)?.remove();
    panel = undefined;
}
