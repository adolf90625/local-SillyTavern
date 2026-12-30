import { template, makePanels, originalSettings } from './shared.mjs';

export async function buildSingle(board, options, prefix) {
    options = originalSettings(board, options);
    if (options.style !== 'anime' || options.layout !== 'single') throw new Error('单图画风无效');
    const graph = await template('single', [1,3,4,6,7,8,9,10,11]);
    const panels = makePanels(board, options,
        'Full-color Japanese anime, vertical illustration, single uninterrupted frame, text-free artwork, ');
    graph[6].inputs.text = panels[0].prompt;
    graph[7].inputs.text += ', multiple panels, split screen, collage';
    graph[9].inputs.seed = panels[0].seed;
    graph[11].inputs.filename_prefix = prefix + '-panel-1';
    return { graph, panels, stripNode: 11 };
}
