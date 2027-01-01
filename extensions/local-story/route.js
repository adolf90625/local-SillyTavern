const guarded = /^https?:\/\/127\.0\.0\.1:18098(?:[/?#]|$)/i;
const direct = /^http:\/\/127\.0\.0\.1:809[5678]\/v1\/?$/;

export function quietRoute(c) {
    const o = c.chatCompletionSettings;
    if (c.mainApi !== 'openai' || o?.chat_completion_source !== 'custom') return 'unavailable';
    const manager = c.extensionSettings?.connectionManager;
    const selected = manager?.profiles?.find(p => p.id === manager.selectedProfile);
    const urls = [o.custom_url, selected?.['custom-connection']?.settings?.custom_url, selected?.['api-url']];
    if (urls.some(url => guarded.test(url))) return 'guarded';
    if (o.reverse_proxy || !direct.test(o.custom_url) || urls.some(url => url && String(url).replace(/\/$/, '') !== String(o.custom_url).replace(/\/$/, ''))) return 'unavailable';
    return 'direct';
}
