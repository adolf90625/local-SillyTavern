// The only inputs to the command are names from this installed, static catalog.
const key = 'local-profile-switch.applied';
const local = path => new URL(path, import.meta.url);
const endpoint = route => 'http://127.0.0.1:' + route.port + '/v1';

export function requested(ticket, catalog, last, now = Date.now()) {
    if (!ticket || !Object.hasOwn(catalog, ticket.route) || ticket.id === last ||
        !/^[a-f0-9]{32}$/.test(ticket.id) || !/^[a-f0-9]{32}$/.test(ticket.run) ||
        !Number.isSafeInteger(ticket.until) || ticket.until * 1000 <= now || ticket.until * 1000 > now + 125000) return;
    const target = catalog[ticket.route];
    if (![8095, 8098].includes(target.port) || !/^(Qwen4|Amuse) [A-Za-z]+ (64K|256K|1M)$/.test(target.name)) return;
    return target;
}

function validConnection(settings, route) {
    return settings?.custom_url === endpoint(route) && settings.custom_model === route.model &&
        !settings.reverse_proxy && !settings.custom_include_headers && !settings.custom_include_body &&
        !settings.custom_exclude_body;
}

function validSettings(settings, route) {
    return validConnection(settings, route) && settings.chat_completion_source === 'custom' &&
        settings.stream_openai === true && settings.max_context_unlocked === true &&
        Number(settings.openai_max_context) === route.context && Number(settings.openai_max_tokens) === route.limit;
}

export function resolveProfile(ctx, route) {
    const profiles = ctx.extensionSettings.connectionManager?.profiles?.filter(p => p.name === route.name) ?? [];
    const p = profiles[0];
    const snapshot = p?.['custom-connection'];
    const preset = ctx.getPresetManager('openai')?.getCompletionPresetByName(route.name);
    if (profiles.length !== 1 || !p.id || p.mode !== 'cc' || p.api !== 'custom' ||
        p.preset !== route.name || p['api-url'] !== endpoint(route) || p.model !== route.model ||
        snapshot?.version !== 1 || snapshot.provider || snapshot.credential?.mode !== 'none' ||
        !validConnection(snapshot.settings, route) || !validSettings(preset, route)) {
        throw new Error('Check local connection and preset for ' + route.name);
    }
    return p;
}

export function matches(ctx, route, profile) {
    const o = ctx.chatCompletionSettings;
    return ctx.mainApi === 'openai' && validSettings(o, route) && o.preset_settings_openai === route.name &&
        ctx.extensionSettings.connectionManager.selectedProfile === profile.id;
}

async function read(path) {
    const response = await fetch(local(path), { mode: 'same-origin', cache: 'no-store', redirect: 'error', signal: AbortSignal.timeout(4000) });
    if (!response.ok) throw new Error('Check local-profile-switch installation');
    return response.json();
}

let active = false;
let timer;
let running = false;
let catalog;
let warned = false;

export async function applyTicket(getContext, getTicket, routes, visible) {
    const ticket = await getTicket();
    const ctx = getContext();
    const route = requested(ticket, routes, ctx.accountStorage.getItem(key));
    if (!route || !visible() || ctx.isGenerating()) return;
    const profile = resolveProfile(ctx, route);
    if (!matches(ctx, route, profile) || ctx.onlineStatus === 'no_connection') {
        await ctx.executeSlashCommandsWithOptions('/profile await=true timeout=0 ' + route.name);
    }
    const next = getContext();
    if (!matches(next, route, profile)) throw new Error('Connection change was not confirmed');
    const latest = await getTicket();
    if (latest.id === ticket.id && latest.route === ticket.route && latest.run === ticket.run) {
        next.accountStorage.setItem(key, ticket.id);
    }
}

async function check() {
    if (!active || running || document.hidden) return;
    running = true;
    try {
        catalog ??= await read('./routes.json');
        await applyTicket(() => SillyTavern.getContext(), () => read('./target.json'), catalog,
            () => active && !document.hidden && !window.B1Order?.blocked);
        warned = false;
    } catch (error) {
        if (!warned) console.warn('[local-profile-switch]', error.message);
        warned = true;
    } finally {
        running = false;
    }
}

export function onActivate() {
    if (active) return;
    active = true;
    const c = SillyTavern.getContext();
    c.eventSource.once(c.eventTypes.APP_READY, () => {
        if (!active || timer) return;
        void check();
        timer = setInterval(check, 2500);
        document.addEventListener('visibilitychange', check);
    });
}

export function onDisable() {
    active = false;
    clearInterval(timer);
    timer = undefined;
    document.removeEventListener('visibilitychange', check);
}
