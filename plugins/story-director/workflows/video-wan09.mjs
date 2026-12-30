import { template, node, save, seed } from './shared.mjs';
import { normalizeCamera, presetFor, requireEnglish } from '../contract.mjs';

const wanCamera = {
    fixed: {
        start: 'One continuous shot. Small, smooth movements only. ',
        mid: 'Continue directly from the final frame of the previous shot. Keep the ending pose and direction. Carry the motion smoothly forward without restarting the gesture or cutting. Prior motion: ',
        end: 'Continue directly from the final frame of the previous shot. Keep the ending pose and direction. Follow through without restarting the gesture, then ease into quiet breathing as the fabric settles. Prior motion: ',
        tail: ', fixed camera, no scene cuts. ',
        blockPan: true,
    },
    push_in: {
        start: 'One continuous shot. Slow, steady camera push-in moving gently closer to the subject. Smooth natural movements. ',
        mid: 'Continue directly from the final frame of the previous shot, maintaining the slow steady camera push-in and ending pose without restarting or cutting. Prior motion: ',
        end: 'Continue directly from the final frame of the previous shot, easing the slow camera push-in to a gentle stop with quiet breathing. Prior motion: ',
        tail: ', smooth steady camera push-in, no scene cuts. ',
        blockPan: false,
    },
    orbit: {
        start: 'One continuous shot. Gentle slow camera arc orbiting slightly around the subject with subtle parallax depth. Smooth natural movements. ',
        mid: 'Continue directly from the final frame of the previous shot, maintaining the gentle slow camera arc and ending pose without restarting or cutting. Prior motion: ',
        end: 'Continue directly from the final frame of the previous shot, easing the gentle camera arc to a soft settle with quiet breathing. Prior motion: ',
        tail: ', smooth slow camera arc, no scene cuts. ',
        blockPan: false,
    },
    dynamic: {
        start: 'One continuous dynamic shot. Fluid expressive body movement, lively hair and fabric motion, gentle follow camera. ',
        mid: 'Continue directly from the final frame of the previous shot with fluid ongoing motion, lively hair and fabric movement, and gentle follow camera without cutting. Prior motion: ',
        end: 'Continue directly from the final frame of the previous shot, carrying the fluid motion smoothly to a natural pause with gentle breathing. Prior motion: ',
        tail: ', smooth continuous follow camera, no scene cuts. ',
        blockPan: false,
    },
};

export async function buildWan({ presetId, image, motion, prefix, style, orientation, cameraMode = 'fixed', segment = 1, previousSeed }) {
    const preset = presetFor(presetId, orientation);
    const camKey = normalizeCamera(cameraMode);
    if (preset?.engine !== 'wan' || !camKey || !Number.isInteger(segment) || !preset.segmentFrames[segment - 1]) {
        throw new Error('无效的 Wan 视频参数');
    }
    const cam = wanCamera[camKey];
    const graph = await template('wan', [9,10,11,12,13,14,16,17]);
    const { width, height, segmentFrames } = preset;
    const isLast = segment === segmentFrames.length;
    graph[9].inputs.image = image;
    Object.assign(graph[10].inputs, { width, height, crop: 'center' });
    const look = style?.startsWith('stylized_') ? '2.5D comic illustration' : '2D anime style';
    const action = segment > 1 ? (isLast ? cam.end : cam.mid) : cam.start;
    graph[11].inputs.text = action + requireEnglish(motion) + ', ' + look +
        ', preserve original illustration style' + cam.tail +
        'Keep the same face, hair, outfit, outlines, shading and lighting. No new people or objects. ' +
        'Match the source drawing and color palette frame by frame. ' +
        (cam.blockPan ? 'Locked tripod, stationary background and constant framing.' : 'Maintain one continuous camera trajectory.');
    graph[12].inputs.text += ', extra people, style drift, photorealism, costume change, jump in pose' +
        (cam.blockPan ? ', camera pan' : '');
    const length = segmentFrames[segment - 1];
    Object.assign(graph[13].inputs, { width, height, length });
    do { graph[14].inputs.noise_seed = seed(); } while (graph[14].inputs.noise_seed === previousSeed);
    graph[17].inputs.filename_prefix = prefix + '-seg' + segment;
    if (!isLast) {
        graph[18] = node('ImageFromBatch', { image: ['16', 0], batch_index: -1, length: 1 });
        graph[19] = save(18, prefix + '-lastframe-' + segment);
    }
    return graph;
}
