import test from 'node:test';
import assert from 'node:assert/strict';
import { applyStyle, cacheDependencies, template, templates } from '../workflows/shared.mjs';
import { buildAnimeStrip } from '../workflows/anime3.mjs';
import { buildSingle } from '../workflows/single.mjs';
import { buildStylized } from '../workflows/stylized.mjs';
import { buildWan } from '../workflows/video-wan09.mjs';
import { buildH3 } from '../workflows/video-h3-10.mjs';
import { rules, rulesSingle, inputsFor } from '../storyboard.mjs';
import { capabilities, presetFor } from '../contract.mjs';

const board = rules(inputsFor({ storyText: '走过去，回头，笑了。', characterCard: { description: '短发蓝眼' } }));
const defaults = { style: 'anime' };

test('six pinned hashes, independent graph reads', async () => {
    assert.equal(Object.keys(templates).length, 6);
    for (const [, hash] of Object.values(templates)) assert.match(hash, /^[a-f0-9]{64}$/);
    for (const name of Object.keys(templates)) {
        const graph = await template(name);
        delete graph[1];
        assert.ok((await template(name))[1]);
    }
});

const portrait = rulesSingle(inputsFor({ storyText: '她含泪回头。', characterCard: { description: '短发蓝眼' } }));
const single = { ...defaults, layout: 'single' };

test('a mismatched SHA-256 stops the job before submission', async () => {
    const pinned = templates.single[1];
    try {
        templates.single[1] = '0'.repeat(64);
        await assert.rejects(buildSingle(portrait, single, 'test'), /工作流校验失败/);
    } finally {
        templates.single[1] = pinned;
    }
    assert.ok(await template('single'));
});


test('every public API graph has valid links, neutral assets and no style add-ons', async () => {
    for (const id of Object.keys(templates)) {
        const graph = await template(id);
        assert.doesNotMatch(JSON.stringify(graph), /lora/i);
        for (const n of Object.values(graph)) {
            assert.ok(n.class_type);
            for (const [field, value] of Object.entries(n.inputs)) {
                if (Array.isArray(value)) {
                    assert.ok(graph[value[0]], id + ' missing input ' + value[0]);
                    assert.ok(Number.isInteger(value[1]) && value[1] >= 0);
                }
                if (/^(unet|model|clip|vae)_name$/.test(field)) assert.match(value, /^your_[a-z0-9_]+\.safetensors$/);
            }
        }
    }
    await assert.rejects(template('../other'));
    await assert.rejects(template('wan', [999]));
});

for (const id of ['anime3', 'single', 'stylized_fast', 'stylized_hq']) {
    test(id + ' local LoRA insertion is opt-in, bounded and isolated', async () => {
        const graph = await template(id);
        const key = 'STORY_DIRECTOR_' + (id.startsWith('stylized') ? 'STYLIZED' : 'ANIME') + '_LORA';
        for (const file of ['../bad.safetensors', 'not-a-model', 'folder/file.safetensors']) {
            assert.throws(() => applyStyle(graph, id, { [key]: file }));
        }
        const env = { [key]: 'optional_style_lora.safetensors' };
        for (const strength of ['0', '-0.5', '1.1', 'NaN']) {
            assert.throws(() => applyStyle(graph, id, { ...env, [key + '_STRENGTH']: strength }));
        }
        applyStyle(graph, id, env);
        assert.deepEqual(graph[2], { class_type: 'LoraLoaderModelOnly',
            inputs: { model: ['1', 0], lora_name: env[key], strength_model: 0.65 } });
        for (const n of (id === 'anime3' ? [9,19,29] : [id === 'single' ? 9 : 3])) {
            assert.deepEqual(graph[n].inputs.model, ['2', 0]);
        }
        assert.throws(() => applyStyle(graph, id, env));
        assert.equal((await template(id))[2], undefined);
    });
}

for (const style of ['anime', 'stylized_fast', 'stylized_hq']) {
    test(style + ' native portrait dimensions and reroll after switching controls', async () => {
        const build = style === 'anime' ? buildSingle : buildStylized;
        const opts = { ...single, style };
        const { graph, panels, stripNode } = await build(portrait, opts, 'art');
        const sampler = style === 'anime' ? 9 : 11;
        assert.deepEqual(graph[sampler - 1].inputs, { width: 832, height: 1216, batch_size: 1 });
        assert.equal(graph[sampler].inputs.steps, style === 'stylized_hq' ? 28 : 8);
        assert.equal(graph[sampler].inputs.seed, panels[0].seed);
        assert.equal(graph[stripNode].inputs.filename_prefix, 'art-panel-1');
        assert.equal(panels.length, 1);
        assert.match(panels[0].prompt, /short hair/);
        const record = { ...opts, panels, comicId: 'sdc-portrait' };
        const next = await build(record, { ...defaults, rerollComicId: record.comicId,
            rerollPanel: 1, promptOverrides: ['A blue scarf'] }, 'next');
        assert.equal(next.panels[0].prompt, 'A blue scarf');
        assert.equal(next.graph[style === 'anime' ? 6 : 8].inputs.text, 'A blue scarf');
        assert.notEqual(next.panels[0].seed, panels[0].seed);
        await assert.rejects(build({ ...record, panels: [] }, { ...opts, rerollComicId: record.comicId, rerollPanel: 1 }, 'bad'));
    });
}

test('anime strip has three separate samplers, raw panels and one column', async () => {
    const { graph, panels } = await buildAnimeStrip(board, defaults, 'art');
    for (const [i, panel] of panels.entries()) {
        const id = 9 + 10 * i;
        assert.equal(graph[id].inputs.seed, panel.seed);
        assert.equal(graph[id - 3].inputs.text, panel.prompt);
        assert.deepEqual(graph[id].inputs.model, ['1', 0]);
        assert.deepEqual(graph[51 + i].inputs.images, [String(id + 1), 0]);
        assert.equal(graph[51 + i].inputs.filename_prefix, 'art-panel-' + (i + 1));
    }
    assert.equal(graph[50].inputs.num_columns, 1);
    assert.deepEqual(graph[11].inputs.images, ['50', 0]);
    assert.equal(graph[11].inputs.filename_prefix, 'art-strip');
    assert.equal(new Set(panels.map(p => p.seed)).size, 3);
});

for (const style of ['stylized_hq', 'stylized_fast']) {
    test(style + ' independent samplers and vertical layout', async () => {
        const { graph: g, stripNode } = await buildStylized(board, { ...defaults, style }, 'art');
        const layout = await template('anime3');
        const fast = style === 'stylized_fast';
        assert.equal(g[9].inputs.text, '');
        assert.equal(Object.values(g).filter(n => n.class_type === 'SaveImage').length, 4);
        for (let i = 0; i < 3; i++) {
            const offset = i * 10;
            const sampler = g[11 + offset].inputs;
            assert.deepEqual(sampler.model, [fast ? '4' : '3', 0]);
            assert.equal(sampler.steps, fast ? 8 : 28);
            assert.deepEqual(sampler.negative, ['9', 0]);
            assert.deepEqual(sampler.positive, [String(8 + offset), 0]);
            assert.deepEqual(sampler.latent_image, [String(10 + offset), 0]);
            assert.deepEqual(g[10 + offset].inputs, { width: 832, height: 640, batch_size: 1 });
            assert.deepEqual(g[8 + offset].inputs.clip, ['5', 0]);
            assert.match(g[8 + offset].inputs.text, /Stylized 2.5D.*short hair/);
            assert.deepEqual(g[12 + offset].inputs.vae, ['6', 0]);
            assert.deepEqual(g[51 + i].inputs.images, [String(12 + offset), 0]);
            assert.deepEqual(g[13 + offset].inputs.image, g[51 + i].inputs.images);
            assert.equal(g[13 + offset].inputs.left, 4);
            assert.equal(g[14 + offset].inputs.left, 12);
            assert.equal(g[14 + offset].inputs.color, '255, 255, 255');
        }
        for (const id of [48,49,50]) assert.deepEqual(g[id], layout[id]);
        assert.deepEqual(g[stripNode].inputs.images, ['50', 0]);
    });
}

for (const style of ['anime', 'stylized_hq', 'stylized_fast']) {
    test(style + ' byte-identical non-target inputs across serialized rerolls and changed toolbar settings', async () => {
        const build = style === 'anime' ? buildAnimeStrip : buildStylized;
        const original = { ...defaults, style };
        const { graph, panels } = await build(board, original, 'first');
        const record = JSON.parse(JSON.stringify({ ...original, panels, scene: board.scene, comicId: 'sdc-old' }));
        for (const rerollPanel of [1, 2, 3]) {
            const base = (rerollPanel - 1) * 10;
            const sampler = base + (style === 'anime' ? 9 : 11);
            const clip = base + (style === 'anime' ? 6 : 8);
            const retained = cacheDependencies(graph, rerollPanel);
            assert.equal(retained.length, 2);
            for (const { nodes } of retained) {
                const types = nodes.map(id => graph[id].class_type);
                for (const type of ['CLIPTextEncode', 'UNETLoader', 'VAEDecode', 'KSampler']) {
                    assert.ok(types.includes(type));
                }
                assert.ok(types.some(type => /^Empty.*LatentImage$/.test(type)));
                assert.ok(!nodes.includes(String(sampler)));
            }
            for (const edit of [null, 'new gesture']) {
                const changes = ['ignored', 'ignored', 'ignored'];
                changes[rerollPanel - 1] = edit;
                const { graph: next } = await build(record, { ...defaults, rerollPanel, promptOverrides: changes,
                    style: style === 'anime' ? 'stylized_hq' : 'anime', rerollComicId: record.comicId }, 'second');
                const expected = structuredClone(graph);
                assert.notEqual(next[sampler].inputs.seed, graph[sampler].inputs.seed);
                expected[sampler].inputs.seed = next[sampler].inputs.seed;
                if (edit) expected[clip].inputs.text = edit;
                for (const node of Object.values(expected)) {
                    if (node.class_type === 'SaveImage') node.inputs.filename_prefix = node.inputs.filename_prefix.replace('first-', 'second-');
                }
                // Byte comparison also catches reordered object keys, extra nodes or changed shared inputs.
                assert.deepEqual(Buffer.from(JSON.stringify(next)), Buffer.from(JSON.stringify(expected)));
            }
        }
    });

    test(style + ' reroll preserves all other prompts and seeds', async () => {
        const build = style === 'anime' ? buildAnimeStrip : buildStylized;
        const opts = { ...defaults, style };
        const { panels } = await build(board, opts, 'initial');
        for (const change of [null, 'new prompt']) {
            const { panels: next } = await build({ ...board, panels }, {
                ...opts, rerollPanel: 2, promptOverrides: ['ignore', change, 'ignore'],
            }, 'again');
            assert.deepEqual(next[0], panels[0]);
            assert.deepEqual(next[2], panels[2]);
            assert.notEqual(next[1].seed, panels[1].seed);
            assert.equal(next[1].prompt, change ?? panels[1].prompt);
        }
    });
}

const video = { motion: 'Gentle blink', sound: 'Rain', prefix: 'take', image: 'panel.png' };
for (const preset of capabilities.videoPresets) {
    test(preset.id + ' portrait dimensions apply to resize and generation, landscape remains unchanged', async () => {
        const wan = preset.engine === 'wan';
        const build = wan ? buildWan : buildH3;
        for (const orientation of ['portrait', 'landscape', undefined]) {
            const expected = orientation === 'portrait' ? (preset.width === 768 ? [576,832] : [512,768])
                : [preset.width, preset.height];
            for (let i = 0; i < preset.segmentFrames.length; i++) {
                const g = await build({ ...video, orientation, presetId: preset.id, segment: i + 1 });
                for (const id of wan ? [10,13] : [7,9]) {
                    assert.deepEqual([g[id].inputs.width, g[id].inputs.height], expected);
                }
                assert.equal(g[wan ? 13 : 9].inputs.length, preset.segmentFrames[i]);
            }
        }
        assert.equal(presetFor(preset.id).width, preset.id.endsWith('768') ? 768 : 640);
    });
}
for (const presetId of ['wan_5s_640','wan_5s_768','wan_8s_640','wan_10s_640','wan_15s_640','wan_20s_640','wan_15s_768','wan_20s_768']) {
    test(presetId + ' frame and multi-segment continuation graph', async () => {
        const preset = presetFor(presetId);
        const total = preset.segmentFrames.length;
        const width = presetId.endsWith('768') ? 768 : 640;
        let prevSeed;
        for (let seg = 1; seg <= total; seg++) {
            const g = await buildWan({ ...video, presetId, image: seg === 1 ? video.image : 'tail-' + seg + '.png', segment: seg, previousSeed: prevSeed });
            assert.equal(g[17].inputs.frame_rate, preset.fps);
            assert.equal(g[9].inputs.image, seg === 1 ? video.image : 'tail-' + seg + '.png');
            for (const id of [10,13]) {
                assert.equal(g[id].inputs.width, width);
                assert.equal(g[id].inputs.height, width * 0.75);
            }
            assert.equal(g[10].inputs.crop, 'center');
            assert.equal(g[13].inputs.length, preset.segmentFrames[seg - 1]);
            assert.match(g[11].inputs.text, /Gentle blink, 2D anime style, preserve original illustration style, fixed camera, no scene cuts/);
            if (seg === 1) {
                assert.match(g[11].inputs.text, /continuous shot.*No new people/);
                assert.match((await buildWan({ ...video, presetId, style: 'stylized_fast' }))[11].inputs.text, /2\.5D comic/);
            } else {
                assert.notEqual(g[14].inputs.noise_seed, prevSeed);
                assert.match(g[11].inputs.text, /^Continue.*final frame.*ending pose.*without restarting/);
                if (seg === total) assert.match(g[11].inputs.text, /breathing/);
            }
            if (seg < total) {
                assert.deepEqual(g[18], { class_type: 'ImageFromBatch', inputs: { image: ['16',0], batch_index: -1, length: 1 } });
                assert.deepEqual(g[19].inputs.images, ['18',0]);
            } else {
                assert.equal(g[18], undefined);
            }
            prevSeed = g[14].inputs.noise_seed;
        }
    });
}
for (const presetId of ['h3_5s_640','h3_7s_640','h3_10s_640','h3_15s_640','h3_20s_640']) {
    test(presetId + ' audio, multi-segment length and outline protection', async () => {
        const preset = presetFor(presetId);
        const total = preset.segmentFrames.length;
        for (const cameraMode of ['fixed', 'push_in', 'orbit', 'dynamic']) {
            let prevSeed;
            for (let seg = 1; seg <= total; seg++) {
                const g = await buildH3({ ...video, presetId, cameraMode, segment: seg, previousSeed: prevSeed });
                assert.equal(g[17].inputs.frame_rate, preset.fps);
                assert.equal(g[6].inputs.image, video.image);
                assert.equal(g[7].inputs.width, 640);
                assert.equal(g[9].inputs.height, 480);
                assert.equal(g[9].inputs.length, preset.segmentFrames[seg - 1]);
                assert.match(g[9].inputs.prompt, /Gentle blink.*Rain/);
                assert.match(g[9].inputs.prompt, /Natural ambient audio.*breathing.*fabric rustle.*no background music/);
                if (seg > 1) {
                    assert.notEqual(g[10].inputs.noise_seed, prevSeed);
                    assert.match(g[9].inputs.prompt, /^Continue.*final frame/);
                }
                assert.deepEqual(g[3].inputs.model, ['1', 0]);
                assert.deepEqual(g[17].inputs.audio, ['15',0]);
                if (seg < total) {
                    assert.deepEqual(g[18], { class_type: 'ImageFromBatch', inputs: { image: ['16',0], batch_index: -1, length: 1 } });
                    assert.deepEqual(g[19].inputs.images, ['18',0]);
                } else {
                    assert.equal(g[18], undefined);
                }
                prevSeed = g[10].inputs.noise_seed;
            }
        }
    });
}

test('no Chinese in manual prompts, stored prompts or video conditioning', async () => {
    await assert.rejects(buildAnimeStrip(board, { ...defaults, promptOverrides: ['Black 发'] }, 'art'), /english_required/);
    const { panels } = await buildAnimeStrip(board, defaults, 'art');
    panels[1].prompt = '中文';
    await assert.rejects(buildAnimeStrip({ panels }, { ...defaults, rerollPanel: 1 }, 'reroll'), /english_required/);
    await assert.rejects(buildWan({ ...video, presetId: 'wan_5s_640', motion: 'blink 眨眼' }), /english_required/);
    await assert.rejects(buildH3({ ...video, presetId: 'h3_5s_640', sound: 'rain 雨' }), /english_required/);
    const h3 = await buildH3({ ...video, presetId: 'h3_5s_640', sound: 'Loud piano music' });
    assert.doesNotMatch(h3[9].inputs.prompt, /piano/);
});

test('all four camera modes update Wan2.2 and H3 prompts and unblock camera pan when moving', async () => {
    for (const [cameraMode, wanRe, h3Re, blockPan] of [
        ['fixed', /fixed camera, no scene cuts/, /Fixed camera/, true],
        ['push_in', /camera push-in/, /camera push-in/, false],
        ['orbit', /camera arc orbiting/, /camera arc orbiting/, false],
        ['dynamic', /dynamic shot.*follow camera/, /Fluid expressive.*follow camera/, false],
    ]) {
        const w1 = await buildWan({ ...video, presetId: 'wan_10s_640', cameraMode, segment: 1 });
        const w2 = await buildWan({ ...video, presetId: 'wan_10s_640', cameraMode, segment: 2, previousSeed: w1[14].inputs.noise_seed });
        assert.match(w1[11].inputs.text, wanRe);
        assert.match(w2[11].inputs.text, /^Continue.*final frame/);
        assert.equal(w1[12].inputs.text.includes('camera pan'), blockPan);
        const h1 = await buildH3({ ...video, presetId: 'h3_5s_640', cameraMode });
        assert.match(h1[9].inputs.prompt, h3Re);
    }
    await assert.rejects(buildWan({ ...video, presetId: 'wan_5s_640', cameraMode: 'fly_drone' }));
    await assert.rejects(buildH3({ ...video, presetId: 'h3_5s_640', cameraMode: 'fly_drone' }));
});

test('CFG 1 framing, appearance and camera constraints reach the positive encoders', async () => {
    const comic = (await buildAnimeStrip(board, defaults, 'test')).graph;
    for (const node of [6, 16, 26]) {
        assert.equal(comic[node + 3].inputs.cfg, 1);
        assert.match(comic[node].inputs.text, /full-bleed scene.*text-free.*consistent face, hairstyle, outfit/);
    }
    const image = (await buildSingle(portrait, single, 'test')).graph;
    assert.equal(image[9].inputs.cfg, 1);
    assert.match(image[6].inputs.text, /vertical illustration.*single uninterrupted frame.*text-free/);
    const wan = await buildWan({ ...video, presetId: 'wan_5s_640' });
    assert.equal(wan[14].inputs.cfg, 1);
    assert.equal(wan[15].inputs.cfg, 1);
    assert.match(wan[11].inputs.text, /source drawing.*color palette.*Locked tripod.*constant framing/);
    const moving = await buildWan({ ...video, presetId: 'wan_5s_640', cameraMode: 'orbit' });
    assert.doesNotMatch(moving[11].inputs.text, /Locked tripod/);
});
