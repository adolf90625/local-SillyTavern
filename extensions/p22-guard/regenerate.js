import { TARGET } from './contract.js';

const guardRoot = new URL(TARGET).origin;
export const isRegenerateCommand = text => /^\s*\/regen(?:erate)?(?=\s|\||$)/i.test(text);

export function isGuardRoute(c) {
    if (c.mainApi !== 'openai' || c.chatCompletionSettings?.chat_completion_source !== 'custom') return false;
    const manager = c.extensionSettings?.connectionManager;
    const urls = [c.chatCompletionSettings.custom_url];
    for (const profile of manager?.profiles ?? []) {
        if (manager.selectedProfile && profile.id === manager.selectedProfile) {
            urls.push(profile['api-url'], profile['custom-connection']?.settings?.custom_url);
        }
    }
    return urls.some(url => {
        try { return new URL(url).origin === guardRoot; } catch { return false; }
    });
}

export function blockRegeneration(event, c) {
    if (!isGuardRoute(c)) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
}
