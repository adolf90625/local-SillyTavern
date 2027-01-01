export function owner({ groupId, characterId, characters }) {
    if (groupId !== null && groupId !== undefined && groupId !== '') return 'group/' + groupId;
    const avatar = characters?.[characterId]?.avatar;
    return avatar ? 'card/' + avatar : null;
}

export function tracked(configured, available) {
    if (!Array.isArray(configured)) return [];
    return [...new Set(configured.filter(name => typeof name === 'string' && name && available.includes(name)))];
}

export function setEntries(data, enabled) {
    if (!data?.entries || typeof data.entries !== 'object' || typeof enabled !== 'boolean') {
        throw new TypeError('Invalid World Info batch');
    }
    let changed = false;
    for (const entry of Object.values(data.entries)) {
        if (entry && entry.disable !== !enabled) {
            entry.disable = !enabled;
            changed = true;
        }
    }
    if (Array.isArray(data.originalData?.entries)) {
        for (const entry of data.originalData.entries) {
            if (entry && entry.enabled !== enabled) {
                entry.enabled = enabled;
                changed = true;
            }
        }
    }
    return changed;
}

export function protectScan(lore, names) {
    for (const group of [lore.globalLore, lore.characterLore, lore.chatLore, lore.personaLore]) {
        for (const entry of group ?? []) if (names.has(entry.world)) entry.disable = true;
    }
}

// The browser never submits a whole book. This also avoids cancelling the
// shared debounce timer used by the native World Info editor.
export async function switchApi(ctx, action, name, patch = {}) {
    const res = await fetch('/api/plugins/world-switches/' + action, {
        method: 'POST', headers: ctx.getRequestHeaders(), cache: 'no-store', redirect: 'error',
        body: JSON.stringify({ name, ...patch }), signal: AbortSignal.timeout(7000),
    });
    if (!res.ok) throw new Error('World Info HTTP ' + res.status);
    const result = await res.json();
    if (!result?.ok || !result.data?.entries || !/^[a-f0-9]{64}$/.test(result.revision)) {
        throw new Error('Invalid World Info response');
    }
    return result;
}

export async function updateBook({ name, enabled, api, cache, current, wait, refresh }) {
    const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const dirty = disk => cache.has(name) && !equal(cache.get(name), disk);
    let snapshot = await api('snapshot', name);
    if (dirty(snapshot.data)) {
        await wait(1200);
        if (!current()) return;
        snapshot = await api('snapshot', name);
    }
    if (!current()) return;
    const disk = snapshot.data;
    if (dirty(disk)) throw new Error('Unsaved World Info changes');
    const next = structuredClone(disk);
    if (!setEntries(next, enabled)) return disk;

    const saved = await api('apply', name, { revision: snapshot.revision, enabled });
    if (!equal(saved.data, next)) throw new Error('World Info save conflict');
    const check = await api('snapshot', name);
    if (check.revision !== saved.revision || !equal(check.data, next) || (dirty(disk) && dirty(next))) {
        throw new Error('World Info save conflict');
    }
    cache.set(name, check.data);
    await refresh(name, structuredClone(check.data));
    return check.data;
}

// Only unfinished automatic resets suppress scans. A failed manual operation
// must not suppress entries that were already enabled on this character.
export function createSwitchQueue({ initial, names, apply, remember, warn, draw, settle }) {
    let previous = initial;
    let pendingOwner = null;
    let epoch = 0;
    let tail = Promise.resolve();
    let busy = false;
    const blocked = new Set();
    const failed = new Set();

    function reconcile() {
        const selected = new Set(names());
        for (const list of [blocked, failed]) {
            for (const name of list) if (!selected.has(name)) list.delete(name);
        }
        if (pendingOwner && pendingOwner === previous && !blocked.size) {
            remember(pendingOwner);
            pendingOwner = null;
        }
    }

    function enqueue(selected, enabled, target = null) {
        if (!target && busy) return tail;
        const batch = [...new Set(selected)].filter(name => names().includes(name));
        if (target) {
            pendingOwner = target;
            blocked.clear();
            failed.clear();
            for (const name of batch) blocked.add(name);
        }
        const version = ++epoch;
        const current = () => epoch === version;
        busy = true;
        draw();
        tail = tail.catch(() => {}).then(async () => {
            // Even an edit reverted to its old value can still have a native save queued.
            if (current() && batch.length && settle) await settle(batch);
            for (const name of batch) {
                if (!current()) return;
                try {
                    await apply(name, enabled, current);
                    if (!current()) return;
                    failed.delete(name);
                    blocked.delete(name);
                } catch (error) {
                    if (current()) {
                        failed.add(name);
                        warn(error, blocked.has(name));
                    }
                }
            }
            if (current()) reconcile();
        }).finally(() => {
            if (current()) {
                busy = false;
                draw();
            }
        });
        return tail;
    }

    return {
        get busy() { return busy; },
        failed,
        blocked,
        enqueue,
        reconcile,
        changed(next) {
            if (!next || next === previous) return;
            const old = previous;
            previous = next;
            if (!old) {
                remember(next);
                return;
            }
            return enqueue(names(), false, next);
        },
        scan(lore, next) {
            const crossing = next && previous && next !== previous;
            protectScan(lore, crossing ? new Set(names()) : blocked);
        },
        dispose() {
            epoch++;
            busy = false;
            pendingOwner = null;
            blocked.clear();
            failed.clear();
        },
    };
}
