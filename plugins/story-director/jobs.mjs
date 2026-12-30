import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { health, blocker, gpuMemory, minimumFree } from './health.mjs';
import { Moss } from './moss.mjs';
import { CpuPlanner } from './cpu-planner.mjs';
import { inputsFor } from './storyboard.mjs';
import { comicFormat, presetFor, RequestError, validate } from './contract.mjs';
import { stripPng, inspectVideo, stitch } from './media-store.mjs';
import { buildAnimeStrip } from './workflows/anime3.mjs';
import { buildSingle } from './workflows/single.mjs';
import { buildStylized } from './workflows/stylized.mjs';
import { buildWan } from './workflows/video-wan09.mjs';
import { buildH3 } from './workflows/video-h3-10.mjs';
import { cacheDependencies } from './workflows/shared.mjs';

const terminal = job => ['completed', 'failed', 'cancelled'].includes(job.state);
const failureWindow = 30 * 60 * 1000;
const maxReleaseAttempts = 3;
const maxCommitAttempts = 3;
const unverified = { code: 'job_unreadable' };
function publicJob({ _resume, ...job }) {
    const comic = job.result?.comic;
    if (comic && !job.result.orientation) {
        const format = comicFormat(comic.layout);
        job.result = { ...job.result, ...format, comic: { ...comic, ...format } };
    }
    return job;
}
const blocked = reason => { throw Object.assign(new RequestError(409, 'blocked'), { blocker: reason }); };
const initial = { comic: 'planning', video: 'preparing' };
const labels = { comic: '正在规划三格分镜', video: '正在准备无框单格' };
const families = { anime: 'anime', stylized_fast: 'stylized', stylized_hq: 'stylized' };

// Surface actionable causes without propagating paths, payloads or raw service errors.
function failureDetails(err, job) {
    if (err instanceof RequestError) {
        if (err.blocker) return [err.blocker.code, [err.blocker.message, err.blocker.hint].join('')];
        if (err.message === 'english_required') return ['english_required', '画面含有非英文提示词。请重新出图，或将微调内容改成英文。'];
    }
    if (err?.code === 'MOSS_FAILED') return ['moss_failed', 'MOSS 已停止生成，请检查工作流节点、模型和显存。'];
    if (err?.code === 'ENOSPC') return ['disk_full', '本地磁盘空间不足，请腾出空间后重试。'];
    if (err?.code === 'ECONNREFUSED') return ['moss_offline', '与 MOSS 的连接中断，请检查 8189 端口。'];
    if (err?.code === 'ENOENT' && err.syscall?.startsWith('spawn')) return ['video_tools_missing', '找不到 FFmpeg 或 FFprobe，请检查本机安装。'];
    if (job.state === 'preparing') return ['video_prepare_failed', '无法准备视频，请检查原分格图片、上传服务和视频工作流。'];
    if (job.stageLabel?.includes('保存') || job.stageLabel?.includes('拼接')) {
        return ['media_failed', '无法保存作品，请检查工作流输出、文件格式和本地可用空间。'];
    }
    return ['generation_failed', '请检查 MOSS、工作流和本机可用空间。'];
}

export class Jobs {
    constructor({ moss = new Moss(), planner = new CpuPlanner(), probe = health, memory = gpuMemory,
        pause = sleep, inspect = inspectVideo } = {}) {
        Object.assign(this, { moss, planner, probe, memory, pause, inspect });
        this.shutdown = new AbortController();
        this.recovered = new Set();
        this.pendingFinal = new Map();
        this.lastFamily = null;
    }

    async checkStatus(options) {
        const report = await this.probe(options);
        if (!report.moss?.online || report.moss.queueRunning || report.moss.queuePending) this.lastFamily = null;
        return report;
    }

    status(store, kind = 'comic') {
        const active = this.active;
        const own = active?.store?.base === store.base;
        return this.checkStatus({
            kind, model: this.planner.model, signal: this.shutdown.signal,
            activeJobId: active ? (own && active.job?.jobId || 'reserved') : null,
        }).then(report => {
            if (report.activeJobId === 'reserved') report.activeJobId = null;
            if (store.unverifiedJobs) {
                report.unverifiedJobs = store.unverifiedJobs;
                report.readyForArt = false;
                report.blocker = unverified;
            } else if (this.pendingFinal.has(store.base)) {
                report.readyForArt = false;
                report.blocker = blocker('job_active');
            }
            return report;
        });
    }

    recover(store, scan = false) {
        const pending = this.pendingFinal.get(store.base);
        if (pending) {
            try {
                store.saveJob(pending);
                this.pendingFinal.delete(store.base);
            } catch {
                console.warn('[story-director] Terminal job write still pending', pending.jobId);
                return scan ? store.list() : undefined;
            }
        }
        if (!scan && (this.recovered.has(store.base) || this.active || this.shutdown.signal.aborted)) return;
        const records = store.list();
        if (this.active || this.shutdown.signal.aborted) return records;
        const unfinished = records.find(job => !terminal(job) && (!store.unverifiedJobs || job._resume?.ids?.length));
        if (unfinished) {
            this.recovered.delete(store.base);
            this.launch(store, publicJob(unfinished), unfinished._resume);
        } else if (!store.unverifiedJobs) this.recovered.add(store.base);
        else this.recovered.delete(store.base);
        return records;
    }

    list(store, { chatId, pendingOnly }, records = store.list()) {
        const cutoff = Date.now() - failureWindow;
        return records.filter(j => (chatId === undefined || j.binding.chatId === chatId) &&
            (pendingOnly !== '1' || !terminal(j) || (!j.acked && (j.state === 'completed' ||
                (j.state === 'failed' && j.updatedAt >= cutoff))))).map(publicJob);
    }

    get(store, id) {
        return publicJob(store.job(id));
    }

    ack(store, id) {
        const job = this.get(store, id);
        if (!['completed', 'failed'].includes(job.state)) throw new RequestError(409, 'not_completed');
        if (!job.acked) store.saveJob({ ...job, acked: true, updatedAt: Date.now() });
        return { ok: true };
    }

    cancel(store, id) {
        const job = this.get(store, id);
        if (job.state === 'cancelled') return { jobId: id, state: job.state };
        if (terminal(job) || this.pendingFinal.get(store.base)?.jobId === id ||
            (this.active?.store?.base === store.base && this.active.job?.jobId === id && this.active.committing)) {
            throw new RequestError(409, 'already_finished');
        }
        if (this.active?.job?.jobId !== id || this.active.store.base !== store.base) {
            store.saveJob({ ...job, state: 'cancelling' }, store.job(id)._resume);
        } else {
            this.active.mark({ state: 'cancelling', stageLabel: '正在取消任务' });
            this.active.controller.abort();
        }
        return { jobId: id, state: 'cancelling' };
    }

    async release(store) {
        if (store.unverifiedJobs) blocked(unverified);
        if (this.active || this.pendingFinal.has(store.base)) blocked(blocker('job_active'));
        const { signal } = this.shutdown;
        this.active = { store };
        try {
            const report = await this.checkStatus({ signal });
            if (!report.moss.online) blocked(blocker('moss_offline'));
            if (report.moss.queueRunning + report.moss.queuePending) blocked(blocker('moss_busy'));
            await this.unload(signal);
            const { freeMiB, usedMiB } = await this.memory(signal);
            return { ok: true, gpu: { freeMiB, usedMiB } };
        } finally {
            this.active = null;
        }
    }

    async start(store, kind, body) {
        const input = validate(kind, body);
        if (store.unverifiedJobs) blocked(unverified);
        if (this.active || this.pendingFinal.has(store.base)) blocked(blocker('job_active'));
        const previous = kind === 'comic' ? input.options.rerollComicId : input.comicId;
        const source = previous && store.comic(previous);
        if (source) {
            const index = kind === 'video' ? input.panelIndex : input.options.rerollPanel;
            if (index > source.panels.length) throw new RequestError();
            if (kind === 'comic') {
                // A reroll follows the source, even after the toolbar has changed.
                input.options.layout = source.layout;
                if (input.options.promptOverrides?.length > source.panels.length) throw new RequestError();
            }
        }
        this.active = { store }; // Reserve before the first await, across all ST users.
        try {
            // A fresh video always starts cold, including after a restart or an
            // external MOSS job. Reserve across /free and return 409 before upload.
            const signal = this.shutdown.signal;
            if (kind === 'video') await this.gate(kind, signal, true);
            else {
                const report = await this.checkStatus({ kind, signal });
                if (report.blocker) blocked(report.blocker);
            }
            this.shutdown.signal.throwIfAborted();
            const time = Date.now();
            const stageLabel = kind === 'video'
                ? (source.layout === 'single' ? '正在准备竖屏单图' : labels.video)
                : (input.options.layout === 'single' ? '正在总结剧情画面…' : labels.comic);
            const job = {
                jobId: 'sdj-' + randomUUID(), kind, state: initial[kind],
                stageLabel,
                progress: { current: 0, max: 1, stepLabel: '' }, startedAt: time, updatedAt: time,
                binding: input.binding, result: null, error: null, acked: false,
            };
            // Keep only cleaned planning data until MOSS has a prompt ID.
            const resume = { ids: [], input: kind === 'video' ? input : {
                options: input.options, prepared: previous ? undefined : inputsFor(input),
            } };
            store.saveJob(job, resume);
            this.launch(store, job, resume, kind === 'video');
            return { jobId: job.jobId, state: initial[kind] };
        } catch (e) {
            this.active = null;
            throw e;
        }
    }

    launch(store, job, resume, videoPrepared = false) {
        const controller = new AbortController();
        const signal = AbortSignal.any([controller.signal, this.shutdown.signal]);
        const mark = changes => {
            Object.assign(job, changes, { updatedAt: Date.now() });
            store.saveJob(job, terminal(job) ? undefined : resume);
        };
        const task = this.active = { job, store, resume, controller, signal, mark, videoPrepared };
        if (job.state === 'cancelling') controller.abort();
        task.done = this.execute(task).catch(() => {
            this.recovered.delete(store.base);
            console.error('[story-director] 无法持久化任务状态', job.jobId);
        }).finally(() => {
            if (this.active === task) this.active = null;
        });
    }

    async commit(task, final) {
        task.committing = true;
        const { store, job, mark } = task;
        for (let attempt = 1; attempt <= maxCommitAttempts; attempt++) {
            try {
                mark(final);
                return;
            } catch {
                if (attempt < maxCommitAttempts) await sleep(50 * attempt);
            }
        }
        // Keep the result for the next request. Replaying a stale running record
        // would repeat generation or turn a published result into a cancellation.
        this.recovered.delete(store.base);
        this.pendingFinal.set(store.base, job);
        console.error('[story-director] Terminal job write pending', job.jobId);
    }

    async execute(task) {
        const { job, signal, controller, resume } = task;
        let final;
        try {
            signal.throwIfAborted();
            const result = job.kind === 'comic' ? await this.comic(task) : await this.video(task);
            if (!task.committing) signal.throwIfAborted();
            final = { state: 'completed', stageLabel: '已完成', result, progress: { current: 1, max: 1, stepLabel: '已完成' } };
        } catch (err) {
            // On a server restart, preserve the exact prompt ID for reconnection.
            if (this.shutdown.signal.aborted && !controller.signal.aborted) return;
            const cancelled = controller.signal.aborted;
            const [errorCode, error] = failureDetails(err, job);
            final = cancelled ? { state: 'cancelled', stageLabel: '已取消' }
                : { state: 'failed', stageLabel: '生成失败', errorCode, error };
            if (resume?.pending && err?.code !== 'MOSS_FAILED') {
                try { await this.moss.cancel(resume.pending); }
                catch { final = { state: 'failed', stageLabel: '取消未确认', errorCode: 'cancel_unconfirmed', error: '无法确认 MOSS 已停止该任务，请检查队列。' }; }
            }
        }
        await this.commit(task, final);
        if (job.kind === 'video' && !this.shutdown.signal.aborted) await this.cleanupVideo();
    }

    async ensureIdle(signal) {
        const queue = await this.moss.queue(signal);
        signal.throwIfAborted();
        if (queue.queue_running.length || queue.queue_pending.length) {
            this.lastFamily = null;
            blocked(blocker('moss_busy'));
        }
    }

    async unload(signal, settle = true) {
        this.lastFamily = null;
        try {
            await this.ensureIdle(signal);
            await this.moss.free(signal);
        } catch (err) {
            signal.throwIfAborted();
            if (err instanceof RequestError) throw err;
            if (!settle) throw err; // Preserve connection errors for post-video cleanup.
            blocked(blocker('gpu_release_failed'));
        }
        clearTimeout(this.releaseTimer);
        this.releaseTimer = undefined;
        if (settle) await this.pause(2000, undefined, { signal });
    }

    // The caller owns the cross-user reservation. A cancelled task's signal
    // cannot be used for cleanup. Never unload another user's queued work.
    async cleanupVideo(attempt = 1) {
        const { signal } = this.shutdown;
        clearTimeout(this.releaseTimer);
        this.releaseTimer = undefined;
        if (signal.aborted) return;
        try {
            const { moss } = await this.checkStatus({ kind: 'video', signal });
            if (signal.aborted) return;
            if (!moss?.online) {
                this.lastFamily = null;
                console.warn('[story-director] MOSS 离线或队列不可用，已结束视频清理。');
                return;
            }
            if (moss.queueRunning === 0 && moss.queuePending === 0) {
                await this.unload(signal, false);
                return;
            }
        } catch (err) {
            if (signal.aborted) return;
            if (err?.code === 'ECONNREFUSED' || err?.cause?.code === 'ECONNREFUSED' || /\bECONNREFUSED\b/.test(err?.message)) {
                this.lastFamily = null;
                console.warn('[story-director] MOSS 拒绝连接，已结束视频清理。');
                return;
            }
            if (attempt === 1) console.warn('[story-director] 视频结束后未能释放模型，将在空闲时重试。');
        }
        this.deferRelease(attempt);
    }

    deferRelease(attempt) {
        if (this.shutdown.signal.aborted) return;
        if (attempt >= maxReleaseAttempts) {
            console.warn('[story-director] MOSS 仍忙或释放失败，视频清理已达 ' + attempt + ' 次上限。');
            return;
        }
        this.releaseTimer = setTimeout(async () => {
            this.releaseTimer = undefined;
            if (this.active) return this.deferRelease(attempt + 1);
            this.active = {};
            try { await this.cleanupVideo(attempt + 1); }
            finally { this.active = null; }
        }, 5000).unref();
    }

    async gate(kind, signal, forceFree = false, family = null, allowHot = false) {
        let status = await this.checkStatus({ kind, signal });
        signal.throwIfAborted();
        if (status.blocker && status.blocker.code !== 'gpu_busy') blocked(status.blocker);
        // Same-family comics and chained multi-segment video parts reuse MOSS's hot VRAM cache.
        if (!forceFree && family && this.lastFamily === family && (kind === 'comic' || allowHot) &&
            !status.blocker && Number.isFinite(status.gpu.freeMiB) && status.gpu.freeMiB >= 2000) {
            return;
        }
        if (forceFree || status.blocker || !(status.gpu.freeMiB >= minimumFree(kind))) {
            await this.unload(signal);
            status = await this.checkStatus({ kind, signal, afterFree: true });
        }
        signal.throwIfAborted();
        if (status.blocker) blocked(status.blocker);
        if (!Number.isFinite(status.gpu.freeMiB) || status.gpu.freeMiB < minimumFree(kind)) {
            blocked(blocker('gpu_busy', kind, status.gpu));
        }
    }

    async render(task, graph, stageLabel, part = 0, family = null) {
        const { signal, resume, mark, job } = task;
        const resumeId = resume.ids[part];
        // Never disturb a prompt already accepted by MOSS. Check again after
        // planning/upload. A recovered job without a prompt lost its reservation.
        const coldVideo = job.kind === 'video' && part === 0 && !task.videoPrepared;
        const hotSegment = job.kind === 'video' && part > 0;
        if (!resumeId) {
            if (task.store.unverifiedJobs) blocked(unverified);
            await this.gate(job.kind, signal, coldVideo, family, hotSegment);
            await this.ensureIdle(signal);
        }
        signal.throwIfAborted();
        mark({ state: 'running', stageLabel, progress: { current: 0, max: 1, stepLabel: '等待采样' } });
        const outputs = await this.moss.run(graph, {
            signal, resumeId,
            onCache: resume.dependencies && ((cached, executionMs) => {
                task.cache = { executionMs, panels: resume.dependencies.map(({ index, nodes }) =>
                    ({ index, hit: nodes.every(id => cached.has(id)) })) };
            }),
            onForeign: () => { this.lastFamily = null; },
            checkpoint: (id, accepted) => {
                resume.ids[part] = resume.pending = id;
                this.lastFamily = accepted ? family : null;
                if (job.kind === 'comic') delete resume.input;
                mark({});
            },
            progress: ({ node, value, max }) => {
                if (signal.aborted || task.committing || job.state !== 'running') return;
                const index = (job.kind === 'comic' && resume.comic.style === 'anime' ? [9,19,29] : [11,21,31]).indexOf(Number(node));
                mark({
                    stageLabel: job.kind === 'comic' && resume.comic.layout !== 'single' && index >= 0
                        ? '正在绘制漫画（第 ' + (index + 1) + '/3 格）' : stageLabel,
                    progress: { current: value, max, stepLabel: '采样 ' + value + '/' + max },
                });
            },
        }).catch(error => {
            this.lastFamily = null;
            throw error;
        });
        if (resume.pending === resume.ids[part]) delete resume.pending;
        signal.throwIfAborted();
        mark({ stageLabel: '正在保存生成结果' });
        return outputs;
    }

    async comic(task) {
        const { signal, resume, store } = task;
        let graph;
        if (!resume.ids[0]) {
            const { input } = resume;
            const { options } = input;
            const old = options.rerollComicId && store.comic(options.rerollComicId);
            const board = old || await this.planner.plan(input, signal, input.prepared);
            signal.throwIfAborted();
            const { layout = '3panel', style } = old || options;
            const single = layout === 'single';
            const settings = { layout, style };
            const comicId = 'sdc-' + randomUUID();
            const build = style === 'anime' ? (single ? buildSingle : buildAnimeStrip) : buildStylized;
            const built = await build(board, options, comicId);
            graph = built.graph;
            if (old && !single) resume.dependencies = cacheDependencies(graph, options.rerollPanel);
            const url = '/user/images/story-director/' + comicId + '/';
            const panels = built.panels.map(p => ({ ...p, url: url + 'panel-' + p.index + '.png' }));
            resume.comic = {
                comicId, createdAt: Date.now(), ...settings, plannerUsed: board.plannerUsed,
                stripUrl: single ? panels[0].url : url + 'strip.png', scene: board.scene, panels,
            };
            resume.stripNode = built.stripNode;
        }
        const { comic, stripNode } = resume;
        const format = comicFormat(comic.layout);
        Object.assign(comic, format); // Also normalize a pre-layout checkpoint.
        const single = comic.layout === 'single';
        const outputs = await this.render(task, graph, single ? '正在绘制单图…' : '正在绘制漫画', 0, families[comic.style]);
        const nodes = single ? [stripNode] : [stripNode, 51, 52, 53];
        const images = await Promise.all(nodes.map(id => this.moss.download(outputs, id, 'png', signal)));
        await store.saveComic(comic, images, signal);
        task.committing = true;
        return { comicId: comic.comicId, stripUrl: comic.stripUrl, ...format, comic,
            ...(resume.dependencies && { cache: task.cache ?? null }) };
    }

    async video(task) {
        const { signal, resume, store, mark } = task;
        const { comicId, panelIndex, presetId, cameraMode = 'fixed', motionOverride, soundOverride } = resume.input;
        const comic = store.comic(comicId);
        const panel = comic.panels[panelIndex - 1];
        const { engine, segmentFrames, audio, fps, width, height } = presetFor(presetId, comic.orientation);
        const inspect = (file, frames) => this.inspect(file, audio, signal, { width, height, fps, frames, durationSec: frames / fps });
        const total = segmentFrames.length;
        const multi = total > 1;
        const videoId = resume.videoId ??= 'sdv-' + randomUUID();
        const options = { presetId, cameraMode, prefix: videoId, style: comic.style, orientation: comic.orientation,
            motion: motionOverride?.trim() || panel.motion,
            sound: soundOverride?.trim() || panel.sound };
        await mkdir(store.base, { recursive: true });
        const temp = await mkdtemp(path.join(store.base, 'video-'));
        const file = name => path.join(temp, name);
        try {
            let png;
            const output = file('result.mp4');
            const segFiles = [];
            for (let part = 0; part < total; part++) {
                let graph;
                if (!resume.ids[part]) {
                    png ??= await store.panel(comicId, panelIndex, signal);
                    const image = await this.moss.upload(png, signal);
                    const previousSeed = resume.seeds?.[part - 1] ?? (part === 1 ? resume.seed : undefined);
                    graph = engine === 'wan'
                        ? await buildWan({ ...options, image, segment: part + 1, previousSeed })
                        : await buildH3({ ...options, image, segment: part + 1, previousSeed });
                    if (multi) {
                        resume.seeds ??= [];
                        resume.seeds[part] = engine === 'wan' ? graph[14].inputs.noise_seed : graph[10].inputs.noise_seed;
                        if (!part) resume.seed = resume.seeds[0];
                    }
                }
                const label = multi ? '正在生成视频（第 ' + (part + 1) + '/' + total + ' 段）' : '正在生成视频';
                const outputs = await this.render(task, graph, label, part, engine);
                const mp4 = await this.moss.download(outputs, 17, 'mp4', signal);
                const target = multi ? file('seg' + (part + 1) + '.mp4') : output;
                await writeFile(target, mp4, { signal });
                if (multi) await inspect(target, segmentFrames[part]);
                segFiles.push(target);
                if (part < total - 1 && !resume.ids[part + 1]) {
                    png = stripPng(await this.moss.download(outputs, 19, 'png', signal));
                    await writeFile(file('lastframe-' + (part + 1) + '.png'), png, { signal });
                }
            }
            if (multi) {
                mark({ stageLabel: '正在去重并拼接视频' });
                await stitch(segFiles, output, signal, { audio, fps });
            }
            const frames = segmentFrames.reduce((sum, n) => sum + n) - (total - 1);
            const media = await inspect(output, frames);
            signal.throwIfAborted();
            task.committing = true;
            const videoUrl = await store.publish(videoId, output);
            return { videoId, comicId, panelIndex, presetId, videoUrl, ...media };
        } finally {
            await rm(temp, { recursive: true, force: true, maxRetries: 3 }).catch(() =>
                console.warn('[story-director] Temporary video cleanup failed', videoId));
        }
    }

    async exit() {
        this.shutdown.abort();
        clearTimeout(this.releaseTimer);
        this.releaseTimer = undefined;
        await this.active?.done;
        await this.planner.stop();
    }
}
