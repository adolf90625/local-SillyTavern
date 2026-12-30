import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, rmSync } from 'node:fs';
import { mkdir, readFile, writeFile, rename, stat } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { crc32 } from 'node:zlib';
import { comicFormat, presetFor, RequestError, validateDismissal, validId } from './contract.mjs';

const pngSignature = Buffer.from('89504e470d0a1a0a', 'hex');
// Static images and video inputs share the same pixel and color allowlist.
const imageChunks = new Set(['IHDR', 'PLTE', 'tRNS', 'IDAT', 'IEND', 'sRGB', 'gAMA', 'cHRM', 'sBIT']);
const bitDepths = { 0: [1, 2, 4, 8, 16], 2: [8, 16], 3: [1, 2, 4, 8], 4: [8, 16], 6: [8, 16] };
const colorChunkSizes = { sRGB: 1, gAMA: 4, cHRM: 32 };
export function stripPng(buffer) {
    if (!buffer.subarray(0, 8).equals(pngSignature)) throw new Error('PNG 文件头无效');
    const output = [pngSignature];
    let color, depth, palette, data = false, ended = false;
    const seen = new Set();
    for (let pos = 8; pos + 12 <= buffer.length;) {
        const size = buffer.readUInt32BE(pos);
        const end = pos + size + 12;
        const type = buffer.toString('latin1', pos + 4, pos + 8);
        if (end > buffer.length || (pos === 8 && (type !== 'IHDR' || size !== 13))) break;
        if (!/^[a-zA-Z]{4}$/.test(type) || crc32(buffer.subarray(pos + 4, end - 4)) !== buffer.readUInt32BE(end - 4)) break;
        if (imageChunks.has(type)) {
            if (type !== 'IDAT' && seen.has(type)) break;
            seen.add(type);
            output.push(buffer.subarray(pos, end));
        } else if (/^[A-Z]/.test(type)) break;
        if (type === 'IHDR') {
            const width = buffer.readInt32BE(pos + 8), height = buffer.readInt32BE(pos + 12);
            depth = buffer[pos + 16];
            color = buffer[pos + 17];
            if (width <= 0 || height <= 0 || !bitDepths[color]?.includes(depth) ||
                buffer[pos + 18] || buffer[pos + 19] || buffer[pos + 20] > 1) break;
        } else if (Object.hasOwn(colorChunkSizes, type) || type === 'sBIT') {
            const expected = colorChunkSizes[type] ?? ({ 0: 1, 2: 3, 3: 3, 4: 2, 6: 4 })[color];
            if (size !== expected || palette || seen.has('IDAT')) break;
        } else if (type === 'PLTE') {
            palette = size / 3;
            if (seen.has('IDAT') || !size || size % 3 || palette > 256 || [0, 4].includes(color) ||
                (color === 3 && palette > 2 ** depth)) break;
        } else if (type === 'tRNS') {
            if (seen.has('IDAT') || !(color === 3 ? size > 0 && size <= palette : size === ({ 0: 2, 2: 6 })[color])) break;
        } else if (type === 'IDAT') {
            if (ended || (color === 3 && !palette)) break;
            data ||= size > 0;
        } else if (type === 'IEND') {
            if (size || !data) break;
            return Buffer.concat(output);
        } else if (seen.has('IDAT')) ended = true;
        pos = end;
    }
    throw new Error('PNG 数据不完整');
}

export function executable(name) {
    return process.env[name.toUpperCase() + '_BIN'] || name;
}

const execute = promisify(execFile);
const inputOptions = ['-protocol_whitelist', 'file', '-f', 'mov', '-i'];
export async function stitch(filesOrFirst, secondOrOutput, outputOrSignal, signalOrOpts, maybeOpts) {
    const legacy = !Array.isArray(filesOrFirst);
    const files = legacy ? [filesOrFirst, secondOrOutput] : filesOrFirst;
    const output = legacy ? outputOrSignal : secondOrOutput;
    const signal = legacy ? signalOrOpts : outputOrSignal;
    const { audio = false, fps = 16 } = (legacy ? maybeOpts : signalOrOpts) ?? {};
    if (files.length < 2) throw new Error('至少需要两段视频才能拼接');
    const inputs = files.flatMap(file => [...inputOptions, file]);
    const vParts = files.map((_, i) =>
        i ? `[${i}:v]trim=start_frame=1,setpts=PTS-STARTPTS[v${i}]` : '[0:v]setpts=PTS-STARTPTS[v0]');
    const vConcat = files.map((_, i) => `[v${i}]`).join('') + `concat=n=${files.length}:v=1:a=0[v]`;
    const filters = [...vParts, vConcat];
    const mapAndAudio = ['-map', '[v]'];
    if (audio) {
        const trimSec = (1 / fps).toFixed(6);
        const aParts = files.map((_, i) =>
            i ? `[${i}:a]atrim=start=${trimSec},asetpts=PTS-STARTPTS[a${i}]` : '[0:a]asetpts=PTS-STARTPTS[a0]');
        const aConcat = files.map((_, i) => `[a${i}]`).join('') + `concat=n=${files.length}:v=0:a=1[a]`;
        filters.push(...aParts, aConcat);
        mapAndAudio.push('-map', '[a]', '-c:a', 'aac', '-b:a', '192k');
    } else {
        mapAndAudio.push('-an');
    }
    await execute(executable('ffmpeg'), [
        '-nostdin', '-v', 'error', '-y', ...inputs,
        '-filter_complex', filters.join(';'),
        ...mapAndAudio, '-map_metadata', '-1', '-c:v', 'libx264', '-pix_fmt', 'yuv420p',
        '-crf', '18', '-movflags', '+faststart', output,
    ], { signal, timeout: 300000, windowsHide: true });
}

/**
 * @param {string} file
 * @param {boolean} audio
 * @param {AbortSignal} signal
 * @param {{ width: number, height: number, frames: number, fps: number, durationSec: number }} [expected]
 * @returns {Promise<{durationSec: number, hasAudio: boolean}>}
 */
export async function inspectVideo(file, audio, signal, expected) {
    if (!(await stat(file)).size) throw new Error('视频为空');
    const { stdout, stderr } = await execute(executable('ffprobe'), [
        '-v', 'error', '-protocol_whitelist', 'file', '-f', 'mov', '-count_frames', '-show_entries',
        'stream=codec_type,codec_name,pix_fmt,width,height,nb_frames,nb_read_frames,avg_frame_rate,duration:format=duration', '-of', 'json', file,
    ], { signal, timeout: 15000, windowsHide: true });
    const { streams, format } = JSON.parse(stdout);
    const video = streams.find(s => s.codec_type === 'video');
    const hasAudio = streams.some(s => s.codec_type === 'audio');
    const duration = Number(format.duration);
    const frames = Number(video?.nb_read_frames);
    const [num, den] = (video?.avg_frame_rate ?? '').split('/').map(Number);
    const fps = num / den;
    if (stderr.trim() || video?.codec_name !== 'h264' || video.pix_fmt !== 'yuv420p' || audio !== hasAudio ||
        !Number.isFinite(duration) || duration <= 0 || !(video.width > 0 && video.height > 0) ||
        !Number.isSafeInteger(frames) || frames <= 0 || (video.nb_frames && Number(video.nb_frames) !== frames) ||
        !Number.isFinite(fps) || fps <= 0) {
        throw new Error('视频格式或音轨不符合预设');
    }
    if (expected) {
        const tolerance = Math.max(0.1, 2 / expected.fps);
        if (video.width !== expected.width || video.height !== expected.height || frames !== expected.frames ||
            Math.abs(fps - expected.fps) > 0.05 || Math.abs(duration - expected.durationSec) > tolerance ||
            (video.duration != null && Math.abs(Number(video.duration) - expected.durationSec) > tolerance)) {
            throw new Error('Video does not match preset');
        }
    }
    return { durationSec: Math.round(duration * 100) / 100, hasAudio };
}

function checked(id, type) {
    if (!validId(id, type)) throw new RequestError();
    return id;
}

function validJob(job, id) {
    if (job?.jobId !== id || !['comic', 'video'].includes(job.kind) || typeof job.binding?.chatId !== 'string' ||
        typeof job.binding.messageUid !== 'string' || !Number.isFinite(job.startedAt)) return false;
    if (job.state === 'completed') return validId(job.result?.comicId, 'c');
    if (['failed', 'cancelled'].includes(job.state)) return true;
    if (!['planning', 'preparing', 'running', 'cancelling'].includes(job.state) || typeof job.stageLabel !== 'string') return false;
    const { ids, input, comic, pending } = job._resume ?? {};
    if (!Array.isArray(ids) || !ids.every(value => typeof value === 'string' && /^[\w-]{1,100}$/.test(value)) ||
        (pending != null && !ids.includes(pending))) return false;
    if (job.kind === 'video') {
        return validId(input?.comicId, 'c') && [1, 2, 3].includes(input.panelIndex) && Boolean(presetFor(input.presetId));
    }
    return ids.length ? validId(comic?.comicId, 'c') && Array.isArray(comic.panels)
        : Boolean(input?.options && (input.options.rerollComicId || typeof input.prepared?.story === 'string'));
}

export class MediaStore {
    constructor({ root, userImages, files }) {
        this.base = path.join(root, 'story-director');
        this.images = path.join(userImages, 'story-director');
        this.videos = path.join(files, 'story-director');
        this.jobs = path.join(this.base, 'jobs');
        this.manifests = path.join(this.base, 'manifests');
        this.unverifiedJobs = 0;
    }

    // Short synchronous atomic replacements serialize checkpoint and ack writes.
    save(dir, id, value) {
        mkdirSync(dir, { recursive: true });
        const tmp = path.join(dir, randomUUID() + '.tmp');
        try {
            writeFileSync(tmp, JSON.stringify(value), { flag: 'wx', mode: 0o600 });
            renameSync(tmp, path.join(dir, id + '.json'));
        } finally {
            rmSync(tmp, { force: true });
        }
    }

    saveJob(job, resume) {
        const id = checked(job.jobId, 'j');
        // A checkpoint may have become unreadable since this worker started.
        if (existsSync(path.join(this.jobs, id + '.json'))) this.job(id);
        this.save(this.jobs, id, { ...job, _resume: resume });
    }

    load(dir, id) {
        try {
            return JSON.parse(readFileSync(path.join(dir, id + '.json'), 'utf8'));
        } catch (e) {
            if (e.code === 'ENOENT') throw new RequestError(404, 'not_found');
            throw e;
        }
    }

    comic(id) {
        const comic = this.load(this.manifests, checked(id, 'c'));
        return { ...comic, ...comicFormat(comic.layout) };
    }

    // Only the dismissal routes read this file. Preserve unreadable data and
    // salvage valid records without ever returning unchecked fields.
    dismissals() {
        const file = path.join(this.base, 'dismissals.json');
        let raw;
        try { raw = readFileSync(file, 'utf8'); }
        catch (error) {
            if (error.code === 'ENOENT') return [];
            throw error;
        }
        let records;
        try { records = JSON.parse(raw); }
        catch { /* Quarantine below. */ }
        const valid = Array.isArray(records) ? records.filter(record => {
            try { return Boolean(validateDismissal(record)); }
            catch (error) {
                if (error instanceof RequestError) return false;
                throw error;
            }
        }) : [];
        if (!Array.isArray(records) || valid.length !== records.length) {
            writeFileSync(path.join(this.base, 'dismissals-' + randomUUID() + '.corrupt'), raw, { flag: 'wx', mode: 0o600 });
            this.save(this.base, 'dismissals', valid);
        }
        return valid;
    }

    updateDismissal(body, ack = false) {
        const entry = validateDismissal(body);
        const records = this.dismissals();
        const index = records.findIndex(({ binding, url }) => url === entry.url &&
            ['chatId', 'groupId', 'characterAvatar', 'messageUid', 'swipeId'].every(key => binding[key] === entry.binding[key]));
        if (ack) {
            if (index < 0) return { ok: true };
            records.splice(index, 1);
        } else if (index < 0) records.push(entry);
        else {
            const old = records[index];
            const merged = { ...old, ...entry };
            if (old.jobIds && entry.jobIds) merged.jobIds = [...new Set([...old.jobIds, ...entry.jobIds])].slice(-512);
            records[index] = merged;
        }
        this.save(this.base, 'dismissals', records);
        return { ok: true };
    }

    job(id) {
        checked(id, 'j');
        let job;
        try { job = this.load(this.jobs, id); }
        catch (error) {
            if (error instanceof RequestError) throw error;
            throw new RequestError(409, 'job_unreadable');
        }
        if (!validJob(job, id)) throw new RequestError(409, 'job_unreadable');
        return job;
    }

    list() {
        this.unverifiedJobs = 0;
        if (!existsSync(this.jobs)) return [];
        const jobs = [];
        for (const file of readdirSync(this.jobs)) {
            if (!file.endsWith('.json') || !validId(file.slice(0, -5), 'j')) continue;
            try { jobs.push(this.job(file.slice(0, -5))); }
            catch (error) {
                if (error.status === 404) continue;
                this.unverifiedJobs++;
                console.warn('[story-director] Unreadable job preserved', file);
            }
        }
        return jobs.sort((a, b) => b.startedAt - a.startedAt);
    }

    async saveComic(comic, images, signal) {
        const id = checked(comic.comicId, 'c');
        const single = comic.layout === 'single';
        if (images.length !== (single ? 1 : 4)) throw new Error('漫画输出数量不符');
        const dir = path.join(this.images, id);
        await mkdir(dir, { recursive: true });
        for (const [i, png] of images.entries()) {
            const name = single ? 'panel-1.png' : i ? 'panel-' + i + '.png' : 'strip.png';
            await writeFile(path.join(dir, name), stripPng(png), { signal });
        }
        signal.throwIfAborted();
        this.save(this.manifests, id, comic);
    }

    async panel(id, index, signal) {
        if (![1, 2, 3].includes(index)) throw new RequestError();
        return stripPng(await readFile(path.join(this.images, checked(id, 'c'), 'panel-' + index + '.png'), { signal }));
    }

    async publish(id, file) {
        const dest = path.join(this.videos, checked(id, 'v') + '.mp4');
        await mkdir(this.videos, { recursive: true });
        await rename(file, dest);
        return '/user/files/story-director/' + id + '.mp4';
    }
}
