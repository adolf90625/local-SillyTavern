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

// Do not cancel the editor's shared debounce or mutate a cached object before confirmation.
export async function updateBook({ name, enabled, api, cache, current, wait, refresh }) {
    const equal = (a, b) => JSON.stringify(a) === JSON.stringify(b);
    const dirty = disk => cache.has(name) && !equal(cache.get(name), disk);
    let disk = await api('get', name);
    if (dirty(disk)) {
        await wait(1200);
        disk = await api('get', name);
    }
    if (!current()) return;
    if (dirty(disk)) throw new Error('Unsaved World Info changes');
    const next = structuredClone(disk);
    if (!setEntries(next, enabled)) return;
    const latest = await api('get', name);
    if (!current()) return;
    if (!equal(latest, disk) || dirty(disk)) throw new Error('Concurrent World Info edit');
    await api('edit', name, next);
    const saved = await api('get', name);
    if (!equal(saved, next) || (dirty(disk) && dirty(next))) throw new Error('World Info save conflict');
    cache.set(name, saved);
    await refresh(name, structuredClone(saved));
}
