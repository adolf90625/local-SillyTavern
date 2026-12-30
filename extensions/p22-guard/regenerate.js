import { TARGET } from './contract.js';

const guardRoot = new URL(TARGET).origin;
export const isRegenerateCommand = text => /^\s*\/regen(?:erate)?(?=\s|\||$)/i.test(text);

export function blockRegeneration(event, c) {
    if (c.mainApi !== 'openai' || c.chatCompletionSettings?.chat_completion_source !== 'custom') return false;
    const manager = c.extensionSettings?.connectionManager;
    const chosen = manager?.profiles?.find(profile => profile.id === manager.selectedProfile);
    const urls = [c.chatCompletionSettings.custom_url, chosen?.['api-url'], chosen?.['custom-connection']?.settings?.custom_url];
    if (!urls.some(url => {
        try { return new URL(url).origin === guardRoot; } catch { return false; }
    })) return false;
    event.preventDefault();
    event.stopImmediatePropagation();
    return true;
}
