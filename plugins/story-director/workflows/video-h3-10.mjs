import { template, node, save, seed } from './shared.mjs';
import { normalizeCamera, presetFor, requireEnglish } from '../contract.mjs';

const h3Camera = {
    fixed: 'Fixed camera, smooth subtle natural movement. ',
    push_in: 'Slow, steady camera push-in moving gently closer to the subject. ',
    orbit: 'Gentle slow camera arc orbiting slightly around the subject with subtle parallax depth. ',
    dynamic: 'Fluid expressive body movement, lively hair and cloth motion, gentle follow camera. ',
};

export async function buildH3({ presetId, image, motion, sound, prefix, orientation, cameraMode = 'fixed', segment = 1, previousSeed }) {
    const preset = presetFor(presetId, orientation);
    const camKey = normalizeCamera(cameraMode);
    if (preset?.engine !== 'h3' || !camKey || !Number.isInteger(segment) || !preset.segmentFrames[segment - 1]) {
        throw new Error('无效的 H3 视频参数');
    }
    const graph = await template('h3', [1,6,7,9,10,16,17]);
    const { width, height, segmentFrames } = preset;
    const isLast = segment === segmentFrames.length;
    graph[6].inputs.image = image;
    Object.assign(graph[7].inputs, { width, height, crop: 'center' });
    const ambience = /\b(music|song|BGM|soundtrack|melody|singing|piano|lyrics)\b/i.test(sound) ? 'quiet room tone' : requireEnglish(sound);
    const lead = segment > 1
        ? (isLast
            ? 'Continue directly from the final frame of the previous shot without restarting the gesture, easing into quiet breathing. '
            : 'Continue smoothly from the final frame of the previous shot, preserving pose and motion trajectory without restarting or cutting. ')
        : '';
    Object.assign(graph[9].inputs, {
        width, height, length: segmentFrames[segment - 1],
        prompt: lead + h3Camera[camKey] + requireEnglish(motion) + '. One continuous shot. Preserve the original illustration, face, outfit, lighting and outlines. ' +
            'Natural ambient audio only: ' + ambience + '. Soft breathing and faint fabric rustle in sync with the movement. ' +
            'Steady low volume, no background music, speech or sudden sound effects.',
    });
    do { graph[10].inputs.noise_seed = seed(); } while (graph[10].inputs.noise_seed === previousSeed);
    graph[17].inputs.filename_prefix = segmentFrames.length > 1 ? prefix + '-seg' + segment : prefix;
    if (!isLast) {
        graph[18] = node('ImageFromBatch', { image: ['16', 0], batch_index: -1, length: 1 });
        graph[19] = save(18, prefix + '-lastframe-' + segment);
    }
    return graph;
}
