import { readFile } from 'node:fs/promises';
import { createHash, randomInt } from 'node:crypto';
import path from 'node:path';
import { requireEnglish } from '../contract.mjs';

// 公开版工作流与插件仅保留全年龄内容，已移除特定画风 LoRA 与不适宜的提示词预设。如需自定义画风、角色 LoRA 或扩展风格，请参考文档在本地 ComfyUI 工作流模板与配置中自行添加。
// Public workflows and plugins are SFW. Style-specific LoRAs and unsuitable prompt presets have been removed. See WORKFLOW-CUSTOMIZATION.md to add local styles or character LoRAs.
export const templates = {
    anime3: ['anime3.json', '2351a0ac4f27ef8259512376cb6a04c397b24ee6a67510c84d68a4562f0e7e6a'],
    single: ['single.json', '1ab4d060298ebc9ce2bbee98abe0b6133502516f402dcdcc0b86e68bc96d8819'],
    stylized_fast: ['stylized-fast.json', '3374e7fdc727a899c2fb066057b8724054d866eca13f38d6e32d58abcbcaaf67'],
    stylized_hq: ['stylized-hq.json', '71f0ba7caba6399a18a03888542f4cd3f0341425b606232d81ae78f203b33251'],
    wan: ['wan22-i2v.json', '465567633c80af5219ab5b9552e99c50c6e55543619713f6024e98e27445fb2b'],
    h3: ['minimax-h3-i2v.json', '4896c724977143fec2e3c1761637dbcacfa5d9b9daf83e9f10d5561042d42c44'],
};

// Only server-side settings may select local assets. Request fields never name files.
export function applyStyle(graph, id, env = process.env) {
    const family = { anime3: 'ANIME', single: 'ANIME', stylized_fast: 'STYLIZED', stylized_hq: 'STYLIZED' }[id];
    if (!family) return;
    const key = 'STORY_DIRECTOR_' + family + '_LORA';
    const file = env[key];
    if (!file) return;
    const strength = Number(env[key + '_STRENGTH'] || '0.65');
    if (!/^[\p{L}\p{N}_-][\p{L}\p{N}_. -]{0,119}\.safetensors$/u.test(file) ||
        file.includes('..') || !(strength > 0 && strength <= 1) || graph[2]) {
        throw new Error('请核对本地 LoRA 文件名、强度和节点 2。');
    }
    const targets = Object.values(graph).filter(n => n.inputs.model?.[0] === '1');
    if (!targets.length) throw new Error('未找到模型输入');
    graph[2] = node('LoraLoaderModelOnly', { model: ['1', 0], lora_name: file, strength_model: strength });
    for (const target of targets) target.inputs.model = ['2', 0];
}

export async function template(id, required = []) {
    if (!Object.hasOwn(templates, id)) throw new Error('未知工作流');
    const [name, pinned] = templates[id];
    const root = process.env.COMFY_WORKFLOWS_DIR || path.resolve(import.meta.dirname, '../../../workflows');
    const bytes = await readFile(path.join(root, name));
    const hash = process.env['STORY_DIRECTOR_' + id.toUpperCase() + '_SHA256'] || pinned;
    if (createHash('sha256').update(bytes).digest('hex') !== hash.toLowerCase()) {
        throw new Error('工作流校验失败，请重新核对模板与节点。');
    }
    const graph = JSON.parse(bytes.toString().replace(/^\uFEFF/, ''));
    for (const n of required) {
        if (!graph[n]?.class_type || !graph[n].inputs) throw new Error('工作流节点缺失');
    }
    applyStyle(graph, id);
    return graph;
}

export const seed = () => randomInt(2 ** 32);
export const node = (class_type, inputs) => ({ class_type, inputs });
export const save = (id, prefix) => node('SaveImage', { images: [String(id), 0], filename_prefix: prefix });

// Reconstruct from the pinned template and the saved settings, even when
// the toolbar has since changed. Never rebuild a missing prompt from prose.
export function originalSettings(board, options) {
    if (!options.rerollComicId) return options;
    const { comicId, layout = '3panel', style, panels } = board;
    if (comicId !== options.rerollComicId || ![1, 2, 3].includes(options.rerollPanel) || options.rerollPanel > panels.length ||
        panels.length !== (layout === 'single' ? 1 : 3) || panels.some((p, i) => p.index !== i + 1 ||
            !Number.isSafeInteger(p.seed) || !p.prompt)) throw new Error('原分镜记录不完整');
    return { ...options, layout, style };
}

// Track the full dependency tree of each retained VAEDecode. SaveImage,
// padding and strip assembly do not determine sampling cache hits.
export function cacheDependencies(graph, rerollPanel) {
    return [1, 2, 3].filter(i => i !== rerollPanel).map(index => {
        const ids = new Set();
        function visit(id) {
            if (ids.has(id)) return;
            ids.add(id);
            for (const ref of Object.values(graph[id].inputs)) {
                if (Array.isArray(ref) && graph[ref[0]]) visit(ref[0]);
            }
        }
        visit(graph[50 + index].inputs.images[0]);
        return { index, nodes: [...ids] };
    });
}

export function makePanels(board, opts, prefix) {
    if (board.panels.length !== (opts.layout === 'single' ? 1 : 3)) throw new Error('分镜数量与出图形式不符');
    const used = new Set(board.panels.map(p => p.seed));
    return board.panels.map(({ shot, visual, motion, sound, seed: oldSeed, prompt: oldPrompt }, i) => {
        const index = i + 1;
        const keep = opts.rerollPanel && opts.rerollPanel !== index;
        let next = oldSeed;
        if (!keep) {
            do { next = seed(); } while (used.has(next));
            used.add(next);
        }
        const override = opts.promptOverrides?.[i]?.trim();
        const generated = prefix + [board.appearance, board.scene, shot, visual].filter(Boolean).join(', ');
        const prompt = requireEnglish(keep ? oldPrompt : (override || oldPrompt || generated));
        return { index, seed: next, shot, visual, prompt, motion, sound };
    });
}
