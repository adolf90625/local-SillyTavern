const base = '/api/plugins/story-director';

function id(value) {
    if (typeof value !== 'string' || !/^[\w-]+$/.test(value)) {
        throw new ApiError('作品或任务编号无效，请重新选择。', null, 400);
    }
    return encodeURIComponent(value);
}

export class ApiError extends Error {
    constructor(message, blocker, status = 0, code) {
        super(message);
        this.blocker = blocker;
        this.status = status;
        this.code = blocker?.code || code || (status === 400 ? 'invalid_request' : status ? 'local_service_error' : 'connection_failed');
    }
}

export function chinese(value, fallback) {
    return typeof value === 'string' && /[\u3400-\u9fff]/u.test(value) ? value : fallback;
}

const messages = {
    invalid_request: '参数有误，请检查画风、档位和微调内容。',
    english_required: '提示词请使用英文，去掉中文和特殊符号后再试。',
    unauthorized: '登录状态已失效，请刷新页面重新登录。',
    not_found: '没有找到这项任务或作品，请重新选择。',
    local_service_error: '工坊处理失败，请检查本地服务和可用磁盘空间。',
    connection_failed: '暂时连不上漫画工坊，请检查本地服务后重试。',
    generation_failed: '生成失败，请检查 MOSS 队列和可用显存。',
    moss_failed: 'MOSS 生成失败，请检查模型和工作流节点。',
    disk_full: '本地磁盘空间不足，请腾出空间后重试。',
    video_tools_missing: '找不到 FFmpeg 或 FFprobe，请检查安装。',
    video_prepare_failed: '无法准备视频，请检查分格图片和上传服务。',
    media_failed: '无法保存作品，请检查文件格式和磁盘空间。',
    cancel_unconfirmed: '尚未确认任务已停止，请查看 MOSS 队列。',
    gemma_running: '请先停止 Gemma，给画图留出显存。',
    gemma_unknown: '暂时无法确认 Gemma 状态，请稍候再试。',
    moss_offline: '请启动本机 8189 端口的 MOSS。',
    moss_busy: 'MOSS 正在处理其他任务，请等它完成。',
    gpu_busy: '请关闭占用显卡的程序，或在工坊中释放显存。',
    gpu_release_failed: '显存释放失败，请检查 MOSS 后重试。',
    job_active: '请等待上一个任务完成，或先取消它。',
    get job_unreadable() { return SillyTavern.getContext().t`Could not read a job file. Check the Story Director server log.`; },
    already_finished: '任务已经结束。',
    not_completed: '任务还没有结束。',
};

export function issueDetails(error) {
    const reason = error?.blocker ?? error;
    const code = typeof reason?.code === 'string' && Object.hasOwn(messages, reason.code) ? reason.code : 'unknown_error';
    const message = chinese(reason?.message, messages[code] ?? '工坊暂时无法处理，请稍后重试。');
    const status = Number.isInteger(error?.status) && error.status >= 100 && error.status <= 599 ? error.status
        : error?.status === 0 ? '连接失败' : error?.failed ? '生成失败' : '预检';
    return { code, message, hint: chinese(reason?.hint, ''), status };
}

// Strict allowlist only. Never copy response bodies, prompts, bindings, IDs,
// URLs, raw error strings, tokens or arbitrary service-supplied properties.
export function diagnostics(error, health) {
    const { status, code } = issueDetails(error);
    const number = value => Number.isSafeInteger(value) && value >= 0 ? value : '未知';
    const state = value => value === true ? '在线' : value === false ? '离线' : '未知';
    const { gpu, gemma, moss, cpuPlanner } = health ?? {};
    return [
        'Story Director · 状态：' + status + ' · ' + code,
        '本机端口：MOSS 8189 ' + state(moss?.online) + ' · Gemma 8097 ' + state(gemma?.detail === 'unknown' ? null : gemma?.online)
            + ' · Guard 18098 ' + state(gemma?.guardOnline) + ' · CPU 18119 ' + state(cpuPlanner?.running),
        '显存 MiB：可用 ' + number(gpu?.freeMiB) + ' · 已用 ' + number(gpu?.usedMiB) + ' · 总计 ' + number(gpu?.totalMiB),
        'MOSS 队列：运行 ' + number(moss?.queueRunning) + ' · 等待 ' + number(moss?.queuePending),
    ].join('\n');
}

async function request(path, signal, body, root = base) {
    const controller = new AbortController();
    const abort = () => controller.abort();
    signal?.throwIfAborted();
    signal?.addEventListener('abort', abort, { once: true });
    const timeout = setTimeout(abort, path === '/jobs/video' ? 30000 : 20000);
    try {
        const response = await fetch(root + path, {
            method: body === undefined ? 'GET' : 'POST',
            headers: SillyTavern.getContext().getRequestHeaders(),
            mode: 'same-origin', credentials: 'same-origin', redirect: 'error', cache: 'no-store',
            keepalive: path === '/dismissals',
            body: JSON.stringify(body), signal: controller.signal,
        });
        const data = await response.json().catch(() => null);
        const submission = path === '/jobs/comic' || path === '/jobs/video';
        if (!response.ok || !data || data.ok === false ||
            (submission && (typeof data.jobId !== 'string' || !/^sdj-[\w-]{1,80}$/.test(data.jobId) ||
                !['planning', 'preparing', 'queued', 'running'].includes(data.state)))) {
            const fallback = response.status === 404 ? '没有找到漫画工坊服务或任务，请检查服务是否已启动。'
                : '漫画工坊暂时无法处理，请检查本地服务后重试。';
            const code = data?.blocker?.code ?? data?.error;
            const explanation = Object.hasOwn(messages, code) ? messages[code] : fallback;
            throw new ApiError(chinese(data?.blocker?.message ?? data?.message ?? data?.error, explanation),
                data?.blocker, response.status, code);
        }
        return data;
    } catch (error) {
        signal?.throwIfAborted();
        if (error instanceof ApiError) throw error;
        throw new ApiError(messages.connection_failed);
    } finally {
        clearTimeout(timeout);
        signal?.removeEventListener('abort', abort);
    }
}

export const api = {
    patchChat: (body, signal, groupId) => request('/chat/patch', signal, groupId == null ? body :
        { ...body, binding: { ...body.binding, groupId: String(groupId) } }),
    savedChat: (ctx, binding, signal) => ctx.groupId != null
        ? request('/group/get', signal, { id: binding.chatId }, '/api/chats')
        : request('/get', signal, { file_name: binding.chatId, avatar_url: binding.characterAvatar }, '/api/chats'),
    health: (signal, kind) => request(kind === 'video' ? '/health?kind=video' : '/health', signal),
    capabilities: signal => request('/capabilities', signal),
    comic: (comicId, signal) => request('/comics/' + id(comicId), signal),
    submitComic: (body, signal) => request('/jobs/comic', signal, body),
    submitVideo: (body, signal) => request('/jobs/video', signal, body),
    job: (jobId, signal) => request('/jobs/' + id(jobId), signal),
    pending: (chatId, signal) => request('/jobs?chatId=' + encodeURIComponent(chatId) + '&pendingOnly=1', signal),
    dismissals: (chatId, signal) => request('/dismissals?chatId=' + encodeURIComponent(chatId), signal),
    dismiss: body => request('/dismissals', undefined, body),
    ackDismissal: (body, signal) => request('/dismissals/ack', signal, body),
    cancel: (jobId, signal) => request('/jobs/' + id(jobId) + '/cancel', signal, {}),
    ack: (jobId, signal) => request('/jobs/' + id(jobId) + '/ack', signal, {}),
    release: signal => request('/gpu/release', signal, {}),
};
