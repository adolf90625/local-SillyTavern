import { template, makePanels, save, originalSettings } from './shared.mjs';

export async function buildStylized(board, options, prefix) {
    options = originalSettings(board, options);
    const { style } = options;
    if (!['stylized_hq', 'stylized_fast'].includes(style)) throw new Error('画风无效');
    const single = options.layout === 'single';
    const [source, layout] = await Promise.all([
        template(style, [1,3,5,6,8,9,10,11,12,13]),
        single ? null : template('anime3', [48,49,50]),
    ]);
    const panels = makePanels(board, options, 'Stylized 2.5D illustration, clean outlines, ');
    source[9].inputs.text = '';
    if (single) {
        const panel = panels[0];
        source[8].inputs.text = panel.prompt;
        source[11].inputs.seed = panel.seed;
        source[13].inputs.filename_prefix = prefix + '-panel-1';
        return { graph: source, panels, stripNode: 13 };
    }
    const graph = {};
    for (const id of [1,2,3,4,5,6,9]) if (source[id]) graph[id] = source[id];
    panels.forEach(({ index, prompt, seed }, i) => {
        const base = 10 * i;
        const ref = id => [String(base + id), 0];
        const copy = (id, inputs) => {
            const n = structuredClone(source[id]);
            Object.assign(n.inputs, inputs);
            return n;
        };
        graph[base + 8] = copy(8, { text: prompt });
        graph[base + 10] = copy(10, { width: 832, height: 640 });
        graph[base + 11] = copy(11, { seed, positive: ref(8), latent_image: ref(10) });
        graph[base + 12] = copy(12, { samples: ref(11) });
        graph[51 + i] = save(base + 12, prefix + '-panel-' + index);
        graph[base + 13] = layout[base + 13];
        graph[base + 13].inputs.image = ref(12);
        graph[base + 14] = layout[base + 14];
    });
    for (const id of [48,49,50]) graph[id] = layout[id];
    graph[54] = save(50, prefix + '-strip');
    return { graph, panels, stripNode: 54 };
}
