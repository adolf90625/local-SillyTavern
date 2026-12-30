export const QWEN3_4B = 'qwen3-4b';
export const QWEN35_4B = 'qwen3.5-4b';
export const GEMMA4_26B_A4B = 'gemma4-26b-a4b';
export const RPBIZKIT_GEMMA4_V2_Q8 = 'rpbizkit-gemma4-v2-q8';
export const models = [QWEN3_4B, QWEN35_4B, GEMMA4_26B_A4B, RPBIZKIT_GEMMA4_V2_Q8, 'rules'];

export const capabilities = {
  "planners": models,
  "layouts": [
    { "id": "3panel", "label": "3 格条漫" },
    { "id": "single", "label": "总结出单图" }
  ],
  "styles": [
    { "id": "anime", "label": "日漫 3 格", "supportsPanelReroll": true },
    { "id": "stylized_fast", "label": "2.5D 3 格 (极速 8 步)", "supportsPanelReroll": true },
    { "id": "stylized_hq", "label": "2.5D 3 格 (精出 28 步)", "supportsPanelReroll": true }
  ],
  "cameraModes": [
    { "id": "fixed",   "label": "固定微动" },
    { "id": "push_in", "label": "缓慢推近" },
    { "id": "orbit",   "label": "轻柔环绕" },
    { "id": "dynamic", "label": "流畅大动作" }
  ],
  "videoPresets": [
    { "id": "wan_5s_640",  "engine": "wan", "tier": "wan_640", "tierLabel": "流畅无声 (Wan2.2)",     "label": "流畅无声 · 约 5 秒",            "width": 640, "height": 480, "durationSec": 5,  "audio": false, "experimental": false, "fps": 16, "segmentFrames": [81] },
    { "id": "wan_10s_640", "engine": "wan", "tier": "wan_640", "tierLabel": "流畅无声 (Wan2.2)",     "label": "流畅无声 · 约 10 秒（2段无缝）", "width": 640, "height": 480, "durationSec": 10, "audio": false, "experimental": false, "fps": 16, "segmentFrames": [81,81] },
    { "id": "wan_15s_640", "engine": "wan", "tier": "wan_640", "tierLabel": "流畅无声 (Wan2.2)",     "label": "流畅无声 · 约 15 秒（3段无缝）", "width": 640, "height": 480, "durationSec": 15, "audio": false, "experimental": false, "fps": 16, "segmentFrames": [81,81,81] },
    { "id": "wan_20s_640", "engine": "wan", "tier": "wan_640", "tierLabel": "流畅无声 (Wan2.2)",     "label": "流畅无声 · 约 20 秒（4段无缝）", "width": 640, "height": 480, "durationSec": 20, "audio": false, "experimental": true,  "fps": 16, "segmentFrames": [81,81,81,81] },
    { "id": "wan_5s_768",  "engine": "wan", "tier": "wan_768", "tierLabel": "高清无声 (Wan2.2)",     "label": "高清无声 · 约 5 秒",            "width": 768, "height": 576, "durationSec": 5,  "audio": false, "experimental": false, "fps": 16, "segmentFrames": [81] },
    { "id": "wan_10s_768", "engine": "wan", "tier": "wan_768", "tierLabel": "高清无声 (Wan2.2)",     "label": "高清无声 · 约 10 秒（2段无缝）", "width": 768, "height": 576, "durationSec": 10, "audio": false, "experimental": false, "fps": 16, "segmentFrames": [81,81] },
    { "id": "wan_15s_768", "engine": "wan", "tier": "wan_768", "tierLabel": "高清无声 (Wan2.2)",     "label": "高清无声 · 约 15 秒（3段无缝）", "width": 768, "height": 576, "durationSec": 15, "audio": false, "experimental": true,  "fps": 16, "segmentFrames": [81,81,81] },
    { "id": "wan_20s_768", "engine": "wan", "tier": "wan_768", "tierLabel": "高清无声 (Wan2.2)",     "label": "高清无声 · 约 20 秒（4段无缝）", "width": 768, "height": 576, "durationSec": 20, "audio": false, "experimental": true,  "fps": 16, "segmentFrames": [81,81,81,81] },
    { "id": "h3_5s_640",   "engine": "h3",  "tier": "h3_640",  "tierLabel": "原生有声 (MiniMax H3)", "label": "原生有声 · 约 5 秒",            "width": 640, "height": 480, "durationSec": 5,  "audio": true,  "experimental": false, "fps": 24, "segmentFrames": [124] },
    { "id": "h3_10s_640",  "engine": "h3",  "tier": "h3_640",  "tierLabel": "原生有声 (MiniMax H3)", "label": "原生有声 · 约 10 秒（2段无缝）", "width": 640, "height": 480, "durationSec": 10, "audio": true,  "experimental": false, "fps": 24, "segmentFrames": [124,124] },
    { "id": "h3_15s_640",  "engine": "h3",  "tier": "h3_640",  "tierLabel": "原生有声 (MiniMax H3)", "label": "原生有声 · 约 15 秒（3段无缝）", "width": 640, "height": 480, "durationSec": 15, "audio": true,  "experimental": true,  "fps": 24, "segmentFrames": [124,124,124] },
    { "id": "h3_20s_640",  "engine": "h3",  "tier": "h3_640",  "tierLabel": "原生有声 (MiniMax H3)", "label": "原生有声 · 约 20 秒（4段无缝）", "width": 640, "height": 480, "durationSec": 20, "audio": true,  "experimental": true,  "fps": 24, "segmentFrames": [124,124,124,124] }
  ]
};

const legacyVideoPresets = [
  { "id": "wan_8s_640", "engine": "wan", "tier": "wan_640", "tierLabel": "流畅无声 (Wan2.2)", "label": "无声长视频 · 约 8 秒（2段无缝）", "width": 640, "height": 480, "durationSec": 8, "audio": false, "experimental": false, "fps": 16, "segmentFrames": [81,49] },
  { "id": "h3_7s_640",  "engine": "h3",  "tier": "h3_640",  "tierLabel": "原生有声 (MiniMax H3)", "label": "原生有声 · 约 7 秒（实验）", "width": 640, "height": 480, "durationSec": 7, "audio": true,  "experimental": true,  "fps": 24, "segmentFrames": [175] }
];

export function normalizeCamera(value) {
    if (value == null || value === 'fixed') return 'fixed';
    if (value === 'push_in' || value === 'orbit' || value === 'dynamic') return value;
    return null;
}

export function presetFor(id, orientation) {
    const preset = capabilities.videoPresets.find(v => v.id === id)
        ?? legacyVideoPresets.find(v => v.id === id);
    if (!preset || orientation !== 'portrait') return preset;
    const size = preset.width === 768 ? { width: 576, height: 832 } : { width: 512, height: 768 };
    return { ...preset, ...size };
}

// Old manifests and already queued jobs predate both fields.
export function comicFormat(layout = '3panel') {
    return { layout, orientation: layout === 'single' ? 'portrait' : 'landscape' };
}

export const validId = (id, type) => typeof id === 'string' && new RegExp('^sd' + type + '-[a-zA-Z0-9_-]{1,80}$').test(id);

export class RequestError extends Error {
    constructor(status = 400, message = 'invalid_request') {
        super(message);
        this.status = status;
    }
}

function check(ok) {
    if (!ok) throw new RequestError();
}

function fields(obj, allowed) {
    check(obj && Object.getPrototypeOf(obj) === Object.prototype &&
        Object.keys(obj).every(key => allowed.includes(key)));
}

function string(value, limit) {
    check(typeof value === 'string' && value.length <= limit);
}

function fileId(value) {
    string(value, 1024);
    check(value.trim() && !/[\\/\x00-\x1f\x7f]/.test(value) && value !== '.' && value !== '..');
    return value;
}

export function dismissalChat(query) {
    // The host's query parser may return an object with a null prototype.
    fields({ ...query }, ['chatId']);
    return fileId(query?.chatId);
}

// Deletions have no message text, card, display name or mutable row number.
export function validateDismissal(body) {
    fields(body, ['binding', 'url', 'jobIds', 'comicId']);
    const { binding, url, jobIds, comicId } = body;
    fields(binding, ['chatId', 'characterAvatar', 'messageUid', 'swipeId', 'groupId']);
    fileId(binding.chatId);
    fileId(binding.characterAvatar);
    if (Object.hasOwn(binding, 'groupId')) fileId(binding.groupId);
    check(typeof binding.messageUid === 'string' && /^[\w-]{1,128}$/.test(binding.messageUid));
    check(Number.isSafeInteger(binding.swipeId) && binding.swipeId >= 0);
    string(url, 160);
    const image = /^\/user\/images\/story-director\/(sdc-[\w-]{1,80})\/(?:strip|panel-[123])\.png$/.exec(url);
    check(image || /^\/user\/files\/story-director\/sdv-[\w-]{1,80}\.mp4$/.test(url));
    if (Object.hasOwn(body, 'comicId')) check(validId(comicId, 'c') && (!image || image[1] === comicId));
    if (Object.hasOwn(body, 'jobIds')) {
        check(Array.isArray(jobIds) && jobIds.length <= 512 && jobIds.every(id => validId(id, 'j')));
    }
    return body;
}

// Reject names that would be rewritten or truncated by the host sanitizer.
function patchName(value) {
    fileId(value);
    check(value.isWellFormed() && !/[<>:"|?*\x80-\x9f]/.test(value) &&
        !/^\.+$|[. ]$|^(?:con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\..*)?$/i.test(value) &&
        Buffer.byteLength(value) <= 255);
}

export function validateChatPatch(body) {
    const op = body?.op;
    check(['bind', 'attach', 'dismiss'].includes(op));
    fields(body, ['op', 'binding', op === 'bind' ? 'expected' : op === 'attach' ? 'jobId' : 'urls']);
    const { binding, expected, urls } = body;
    fields(binding, ['chatId', 'characterAvatar', 'characterName', 'messageUid', 'messageIndex', 'swipeId', 'groupId']);
    const { chatId, characterAvatar, messageUid, swipeId, groupId } = binding;
    patchName(chatId);
    check(Buffer.byteLength(chatId + '.jsonl') <= 255);
    patchName(characterAvatar);
    check(characterAvatar.endsWith('.png'));
    patchName(characterAvatar.slice(0, -4));
    if (groupId != null) fileId(groupId);
    if (Object.hasOwn(binding, 'characterName')) string(binding.characterName, 1024);
    if (op === 'bind' || Object.hasOwn(binding, 'messageIndex')) {
        check(Number.isSafeInteger(binding.messageIndex) && binding.messageIndex >= 0);
    }
    check(typeof messageUid === 'string' && /^[\w-]{1,128}$/.test(messageUid));
    check(Number.isSafeInteger(swipeId) && swipeId >= 0 && swipeId < 0xffffffff);
    if (op === 'bind') {
        fields(expected, ['mes', 'send_date']);
        string(expected.mes, 100000);
        if (expected.send_date !== null) string(expected.send_date, 1024);
    } else if (op === 'attach') check(validId(body.jobId, 'j'));
    else {
        check(Array.isArray(urls) && urls.length > 0 && urls.length <= 512);
        for (const url of urls) validateDismissal({ binding: { chatId, characterAvatar, messageUid, swipeId }, url });
    }
    return body;
}

export function requireEnglish(value) {
    if (typeof value !== 'string' || !/^[\x20-\x7e\r\n\t]+$/.test(value) || !/[a-z]/i.test(value)) {
        throw new RequestError(400, 'english_required');
    }
    return value;
}

function override(value) {
    if (value == null) return;
    string(value, 1800);
    if (value.trim()) requireEnglish(value);
    check(!/(?:[a-z]+:.*\/\/|[\\/]|<\s*(?:lora|lyco)|\.safetensors|\0)/i.test(value));
}

export function validate(kind, body) {
    fields(body, kind === 'comic'
        ? ['binding', 'storyText', 'recentContext', 'characterCard', 'options']
        : ['binding', 'comicId', 'panelIndex', 'presetId', 'cameraMode', 'motionOverride', 'soundOverride']);
    const { binding } = body;
    fields(binding, ['chatId', 'characterAvatar', 'characterName', 'messageUid', 'messageIndex', 'swipeId']);
    for (const key of ['chatId', 'characterAvatar', 'characterName', 'messageUid']) string(binding[key], 1024);
    for (const n of [binding.messageIndex, binding.swipeId]) check(Number.isSafeInteger(n) && n >= 0);
    if (kind === 'video') {
        const cameraMode = normalizeCamera(body.cameraMode);
        check(validId(body.comicId, 'c') && [1, 2, 3].includes(body.panelIndex) && presetFor(body.presetId) && cameraMode !== null);
        override(body.motionOverride);
        override(body.soundOverride);
        return { ...body, cameraMode };
    }
    const defaults = {
        layout: '3panel', style: 'anime',
        plannerModel: QWEN3_4B, rerollComicId: null, rerollPanel: null, promptOverrides: null,
    };
    fields(body.options ?? {}, Object.keys(defaults));
    const options = { ...defaults, ...body.options };
    const { rerollComicId, rerollPanel, promptOverrides } = options;
    check(capabilities.layouts.some(l => l.id === options.layout));
    const count = options.layout === 'single' ? 1 : 3;
    check(capabilities.styles.some(s => s.id === options.style));
    check(models.includes(options.plannerModel));
    check((rerollComicId === null && rerollPanel === null) ||
        (validId(rerollComicId, 'c') && Number.isInteger(rerollPanel) && rerollPanel >= 1 && rerollPanel <= count));
    if (promptOverrides !== null) {
        check(Array.isArray(promptOverrides) && promptOverrides.length <= count);
        promptOverrides.forEach(override);
    }
    // Older clients still include the original card and chat for a reroll.
    if (rerollPanel != null) return { binding, options };
    string(body.storyText ?? '', 100000);
    check(body.storyText?.trim());
    const { recentContext = [], characterCard = {} } = body;
    check(Array.isArray(recentContext) && recentContext.length <= 20);
    recentContext.forEach(s => string(s, 50000));
    fields(characterCard, ['name', 'description', 'personality', 'scenario']);
    Object.values(characterCard).forEach(s => string(s, 50000));
    return { ...body, options, recentContext, characterCard };
}
