import { template, makePanels, save, originalSettings } from './shared.mjs';

export async function buildAnimeStrip(board, options, prefix) {
    options = originalSettings(board, options);
    if (options.style !== 'anime' || options.layout === 'single') throw new Error('画风或布局无效');
    const graph = await template('anime3', [1,3,4,6,7,8,9,10,11,16,18,19,20,26,28,29,30,48,49,50]);
    const panels = makePanels(board, options,
        'Japanese anime illustration, one full-bleed scene, text-free artwork, consistent face, hairstyle, outfit and lighting. ');
    graph[11].inputs.filename_prefix = prefix + '-strip';
    panels.forEach(({ index, prompt, seed }, i) => {
        graph[6 + 10 * i].inputs.text = prompt;
        graph[9 + 10 * i].inputs.seed = seed;
        graph[51 + i] = save(10 * index, prefix + '-panel-' + index);
    });
    return { graph, panels, stripNode: 11 };
}
