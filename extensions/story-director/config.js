// Offline mirror of the v1 contract. A test compares it with the server defaults.
export const fallbackCapabilities = {
  "planners": ["qwen3-4b", "qwen3.5-4b", "gemma4-26b-a4b", "rpbizkit-gemma4-v2-q8", "rules"],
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

export function validCapabilities(data) {
    function list(items, key, check) {
        return Array.isArray(items) && items.length > 0 && items.every(item =>
            item && typeof item.label === 'string' && item.label.trim() && check(item)) &&
            new Set(items.map(item => item[key])).size === items.length;
    }
    const id = item => typeof item.id === 'string' && /^[\w-]+$/.test(item.id);
    return (data?.planners === undefined || (Array.isArray(data.planners) && data.planners.some(p => fallbackCapabilities.planners.includes(p)) &&
        data.planners.every(p => typeof p === 'string' && p.length) && new Set(data.planners).size === data.planners.length)) &&
        (data?.layouts === undefined || (list(data.layouts, 'id', l => ['3panel', 'single'].includes(l.id)) &&
        data.layouts.some(l => l.id === '3panel'))) &&
        (data?.cameraModes === undefined || list(data.cameraModes, 'id', m => ['fixed', 'push_in', 'orbit', 'dynamic'].includes(m.id))) &&
        list(data?.styles, 'id', s => id(s) && fallbackCapabilities.styles.some(item => item.id === s.id) &&
            typeof s.supportsPanelReroll === 'boolean') &&
        list(data.videoPresets, 'id', p => id(p) && typeof p.engine === 'string' && typeof p.audio === 'boolean' &&
            [p.durationSec, p.width, p.height].every(v => Number.isFinite(v) && v > 0) &&
            (p.segmentFrames === undefined || (Array.isArray(p.segmentFrames) && p.segmentFrames.length > 0 &&
                p.segmentFrames.every(n => Number.isInteger(n) && n > 0) && Number.isFinite(p.fps) && p.fps > 0)));
}

export function reconcile(settings, config) {
    const planners = fallbackCapabilities.planners.filter(id => !config.planners || config.planners.includes(id));
    if (!planners.includes(settings.plannerModel)) settings.plannerModel = planners[0];
    if (!config.layouts?.some(l => l.id === settings.layout)) settings.layout = '3panel';
    if (!config.styles.some(style => style.id === settings.style)) settings.style = config.styles[0].id;
}

export function videoInfo(preset, orientation) {
    const { width, height, audio, experimental, segmentFrames, fps, durationSec } = preset;
    const segments = segmentFrames?.length ?? (preset.engine === 'wan' && durationSec > 5 ? 2 : 1);
    // The seam frame belongs to both clips and is removed once on concatenation.
    const frames = segmentFrames?.reduce((total, n, i) => total + n - (i ? 1 : 0), 0);
    const duration = frames ? frames + ' 帧 · 约 ' + (frames / fps).toFixed(2) + ' 秒' : '约 ' + durationSec + ' 秒';
    const cost = segments > 1
        ? segments + ' 段' + (audio ? '音视频' : '') + '尾帧续拍拼接，预计耗时较长' +
            (durationSec >= 15 ? '（长片可能轻微漂移，建议动作词简短）' : '')
        : audio
            ? (experimental ? '同步生成声音，预计比有声短片更久' : '同步生成声音，预计耗时较长')
            : width > 640 ? '高清渲染，预计比流畅档更久' : '单段渲染，预计耗时最短';
    const size = orientation === 'portrait' ? (width === 768 ? '576 × 832' : '512 × 768') : width + ' × ' + height;
    return size + ' · ' + duration + '。' + cost + '。';
}

function inlineSettings(ctx) {
    return [...new Set([ctx.chatCompletionSettings, ctx.oai_settings, globalThis.oai_settings])]
        .filter(option => option?.media_inlining === true);
}

export function mediaInlined(ctx) {
    return inlineSettings(ctx).length > 0;
}

export function turnOffInlining(ctx, checkbox) {
    const enabled = inlineSettings(ctx);
    if (!enabled.length) return false;
    for (const settings of enabled) settings.media_inlining = false;
    if (checkbox) {
        checkbox.checked = false;
        // ST's input handler also refreshes its feature support flags.
        checkbox.dispatchEvent(new Event('input', { bubbles: true }));
    }
    ctx.saveSettingsDebounced();
    return true;
}
