import { assetUrl, summary } from './binding.js';
import { api, chinese, diagnostics, issueDetails } from './api.js';
import { fallbackCapabilities, videoInfo } from './config.js';

function el(tag, className = '', text = '') {
    const node = document.createElement(tag);
    node.className = className;
    node.textContent = text;
    return node;
}

function button(text, action, className = '') {
    const node = el('button', className, text);
    node.type = 'button';
    node.addEventListener('click', action);
    return node;
}

function toggle(label, action) {
    const row = el('label', 'sdr-toggle');
    const input = el('input');
    input.type = 'checkbox';
    input.onchange = () => action(input.checked);
    row.append(el('span', '', label), input);
    return row;
}

function choices(label, entries, action, className = 'sdr-options') {
    const row = el('div', className);
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', label);
    fillChoices(row, entries, action);
    return row;
}

function fillChoices(row, entries, action) {
    row.replaceChildren();
    for (const [value, name] of entries) {
        const option = button(name, () => action(value));
        option.value = value;
        row.append(option);
    }
}

function select(row, value, disabled = false) {
    for (const option of row.children) {
        option.disabled = disabled;
        option.setAttribute('aria-pressed', String(!disabled && String(option.value) === String(value)));
    }
}

function status(health) {
    if (health === undefined) return '⚪ 点击检查状态';
    if (!health) return '🔴 工坊未连接';
    if (health.readyForArt) return '🟢 MOSS 就绪';
    if (health.blocker?.code === 'gemma_running' || health.gemma?.busy) return '🟠 Gemma 占用显卡中';
    if (health.blocker?.code === 'gemma_unknown') return '🟠 Gemma 状态未知';
    if (!health.moss?.online) return '🔴 MOSS 未启动';
    return health.blocker?.code === 'gpu_busy' ? '🟠 显存不足' : '🟠 正在工作';
}

export function mountControls(settings, actions) {
    const quick = el('details', 'sdr sdr-quick');
    const pill = el('summary');
    const body = el('div', 'sdr-controls');
    quick.append(pill, body);
    // Keep the warning visible even when the quick controls are collapsed.
    const stale = el('div', 'sdr sdr-stale', '另一台设备已更新聊天，作品变更已安全合并。发送消息、编辑正文或使用原生图库删除前，请先刷新聊天，以免覆盖新记录。');
    stale.setAttribute('role', 'alert');
    stale.hidden = true;
    document.getElementById('chat').before(stale);
    document.getElementById('chat').before(quick);
    quick.ontoggle = () => { if (quick.open) actions.health(); };

    const paint = [];
    let config = fallbackCapabilities;
    let health;
    let planner;
    function populate(root) {
        const change = key => value => actions.change(key, value);
        const layout = choices('出图形式', [], change('layout'), 'sdr-layout-options');
        const layoutRow = el('div', 'sdr-layout sdr-row');
        layoutRow.append(el('strong', '', '出图形式'), layout);
        const master = toggle('接管楼层画笔按钮', change('enabled'));
        const style = choices('画风', []);
        const note = el('details', 'sdr-style-note');
        note.append(el('summary', '', '自定义画风 · SFW workflows'),
            el('p', '', '公开版工作流与插件仅保留全年龄内容，已移除特定画风 LoRA 与不适宜的提示词预设。如需自定义画风、角色 LoRA 或扩展风格，请参考文档在本地 ComfyUI 工作流模板与配置中自行添加。'), el('p', '', 'Public workflows and plugins are SFW. Style-specific LoRAs and unsuitable prompt presets have been removed. See WORKFLOW-CUSTOMIZATION.md to add local styles or character LoRAs.'));
        const footer = el('div', 'sdr-row sdr-status');
        const lamp = button('', actions.health);
        lamp.title = '点击重新检查';
        const free = button('释放显存', actions.release);
        footer.append(lamp, free);
        const warning = el('div', 'sdr-inlining sdr-row');
        warning.append(el('span', '', '图片内联已开启。切回纯文本 Gemma 4 前，建议先关掉，以免发送图片时报错。'),
            button('一键关闭图片内联', actions.disableInlining));
        root.append(layoutRow, master, style, note, footer, warning);
        let painted, paintedLayout;
        paint.push(() => {
            const single = settings.layout === 'single';
            if (painted !== config) {
                const layouts = config.layouts ?? [fallbackCapabilities.layouts[0]];
                fillChoices(layout, layouts.map(l => [l.id, l.label]), change('layout'));
            }
            if (painted !== config || paintedLayout !== settings.layout) {
                fillChoices(style, config.styles.map(s => [s.id,
                    single ? s.label.replace('3 格', '单图') : s.label]), change('style'));
                paintedLayout = settings.layout;
                painted = config;
            }
            master.querySelector('input').checked = settings.enabled;
            select(layout, settings.layout ?? '3panel');
            select(style, settings.style);
            warning.hidden = !actions.inlining();
            free.disabled = actions.releasing();
            lamp.textContent = status(health);
            lamp.title = chinese(health?.blocker?.hint, '点击重新检查');
        });
    }
    function refresh() {
        pill.textContent = summary(settings, config);
        if (planner) {
            for (const option of planner.querySelectorAll('option')) {
                option.disabled = Boolean(config.planners && !config.planners.includes(option.getAttribute('value')));
            }
            planner.value = settings.plannerModel;
        }
        for (const update of paint) update();
    }
    populate(body);
    refresh();
    return {
        refresh,
        setStale(value) { stale.hidden = !value; },
        setCapabilities(value) { config = value; refresh(); },
        setHealth(value) { health = value; refresh(); },
        settingsPanel(html) {
            const root = document.getElementById('extensions_settings2');
            root.insertAdjacentHTML('beforeend', html);
            const settingsPanel = root.querySelector('#story-director-settings');
            planner = settingsPanel.querySelector('.sdr-planner');
            planner.onchange = () => actions.change('plannerModel', planner.value);
            populate(settingsPanel.querySelector('.sdr-controls'));
            refresh();
        },
    };
}

function modal(title, compact = false) {
    const dialog = el('dialog', 'sdr sdr-dialog' + (compact ? ' sdr-compact' : ''));
    const header = el('div', 'sdr-row sdr-heading');
    const close = button('关闭', () => dialog.close());
    header.append(el('strong', '', title), close);
    dialog.setAttribute('aria-label', title);
    dialog.append(header);
    document.body.append(dialog);
    dialog.addEventListener('close', () => dialog.remove(), { once: true });
    dialog.addEventListener('keydown', event => {
        if (event.key === 'Escape' && !event.isComposing) {
            event.preventDefault();
            event.stopPropagation();
            dialog.close();
        }
    });
    return dialog;
}

export function showIssue(error, retry) {
    const dialog = modal('🎨 漫画工坊', true);
    const { message, hint, status, code } = issueDetails(error);
    dialog.append(el('strong', '', message));
    if (hint) dialog.append(el('p', 'sdr-note', hint));
    dialog.append(el('small', 'sdr-diagnostic', '状态：' + status + ' · ' + code));
    const row = el('div', 'sdr-row');
    const controller = new AbortController();
    dialog.addEventListener('close', () => controller.abort(), { once: true });
    let snapshot = error?.gpu && error;
    if (!snapshot) api.health(controller.signal).then(h => { snapshot = h; }).catch(() => {});
    const copy = button('复制诊断信息', async () => {
        if (copy.disabled) return;
        copy.disabled = true;
        const text = diagnostics(error, snapshot);
        try {
            await navigator.clipboard.writeText(text);
            copy.textContent = '已复制';
        } catch {
            if (!dialog.open) return;
            const manual = dialog.querySelector('textarea') ?? el('textarea', 'sdr-copy');
            manual.value = text;
            manual.readOnly = true;
            dialog.append(manual);
            manual.select();
            try {
                if (!document.execCommand('copy')) throw new Error();
                manual.remove();
                copy.textContent = '已复制';
            } catch { copy.textContent = '请手动复制下方信息'; }
        } finally { copy.disabled = false; }
    });
    row.append(copy);
    if (retry) row.append(button('我处理好了，重试', () => {
        if (!dialog.open) return;
        dialog.close();
        retry();
    }, 'sdr-primary'));
    dialog.append(row);
    dialog.showModal();
    return dialog;
}

export function openComicPicker(comics, choose) {
    const dialog = modal('选择漫画');
    const grid = el('div', 'sdr-panels sdr-comic-picker');
    for (const [index, comic] of comics.entries()) {
        const tile = el('div', 'sdr-tile');
        const pick = button('', () => {
            if (!dialog.open) return;
            dialog.close();
            choose(comic);
        }, 'sdr-pick');
        const image = el('img');
        image.alt = '';
        image.loading = 'lazy';
        image.src = assetUrl(comic.stripUrl);
        const label = '作品 ' + (index + 1) + ' · ' + (comic.layout === 'single' ? '单图' : '三格条漫');
        pick.append(image, el('span', 'sdr-description', label));
        tile.append(pick);
        grid.append(tile);
    }
    dialog.append(el('p', 'sdr-note', '旧记录缺少生成时间。请选择要制作视频或重画的作品。'), grid);
    dialog.showModal();
    return dialog;
}

export function decorate(row, show, busy, open, repaint, layout = '3panel') {
    row.querySelector('.sd_message_gen')?.classList.toggle('sdr-busy', busy);
    if (!show) {
        row.querySelector('.sdr-tools')?.remove();
        row.querySelector('.sdr-camera')?.remove();
        return;
    }
    const single = layout === 'single';
    const title = layout === 'pick' ? '选图生视频' : single ? '生成视频' : '选格生视频';
    const existing = row.querySelector('.sdr-tools');
    if (existing?.dataset.layout !== layout) {
        existing?.remove();
        const tools = el('div', 'sdr sdr-row sdr-tools');
        tools.dataset.layout = layout;
        tools.append(button('🎬 ' + title, open, 'sdr-primary'), button('↻ 换档重画', () => repaint(null)));
        if (layout === '3panel') tools.append(button('↻ 只重抽第3格', () => repaint(3)));
        row.querySelector('.mes_media_wrapper')?.after(tools);
    }
    let icon = row.querySelector('.sdr-camera');
    if (!icon) {
        icon = button('🎬', open, 'mes_button sdr-camera');
        row.querySelector('.extraMesButtons')?.append(icon);
    }
    icon.title = title;
}

export function createProgress(cancel) {
    const node = el('div', 'sdr sdr-progress');
    const line = el('div', 'sdr-row');
    const title = el('span');
    const clock = el('small');
    const stop = button('■ 取消', cancel);
    const bar = el('progress');
    bar.setAttribute('aria-label', '生成进度');
    line.append(title, clock, stop);
    node.append(line, bar);
    return {
        node,
        update(job) {
            const { progress, state } = job;
            const fallback = job.kind === 'video'
                ? (state === 'preparing' ? '正在释放画图显存…' : '正在加载视频模型…')
                : job.layout === 'single' ? (state === 'planning' ? '正在总结剧情画面…' : '正在绘制单图…')
                : (state === 'planning' ? '正在拆三格分镜…' : '正在绘制 3 格条漫…');
            // The backend uses 0/1 for the loading phase, before any sample exists.
            const waiting = progress?.current === 0 && progress?.max === 1;
            const saving = /保存生成结果|拼接视频/.test(job.stageLabel);
            let label = chinese(job.stageLabel, fallback);
            if (job.kind === 'video' && state === 'running' && waiting && !saving) {
                label = '正在加载视频模型…';
            }
            if (job.kind === 'video' && saving) label = '正在合成 MP4…';
            const step = chinese(progress?.stepLabel, '');
            const cancelling = state === 'cancelling';
            stop.disabled = cancelling || state === 'completed';
            title.textContent = cancelling ? '正在取消…' : label + (step && !saving && !label.includes(step) ? ' · ' + step : '');
            const seconds = Math.max(0, Math.floor((Date.now() - job.startedAt) / 1000));
            clock.textContent = seconds + ' 秒';
            if (!waiting && !saving && Number.isFinite(progress?.current) && progress.max > 0 && progress.current >= 0) {
                bar.max = progress.max;
                bar.value = progress.current;
                clock.textContent = Math.floor(bar.position * 100) + '% · ' + clock.textContent;
            } else {
                bar.removeAttribute('value');
            }
        },
    };
}

export function openStudio(binding, comic, actions, config = fallbackCapabilities) {
    const single = comic.panels.length === 1;
    const dialog = modal(single ? '🎬 生成竖屏视频' : '🎬 选格生视频');
    const editor = el('div', single ? 'sdr-editor sdr-single-editor' : 'sdr-editor');
    const panels = el('div', single ? 'sdr-preview' : 'sdr-panels');
    const durationHeading = el('strong', '', '视频时长');
    const durations = choices('视频时长', [], () => {}, 'sdr-options sdr-durations');
    const presetHeading = el('strong', '', '视频档位');
    const preset = choices('视频档位', []);
    const cameraHeading = el('strong', '', '运镜风格');
    const cameraGroup = choices('运镜风格', [], () => {}, 'sdr-options sdr-camera-modes');
    const estimate = el('div', 'sdr-estimate');
    estimate.setAttribute('aria-live', 'polite');
    const statusBar = el('div', 'sdr-row sdr-preflight');
    const notice = el('span');
    notice.setAttribute('role', 'status');
    const controller = new AbortController();
    dialog.addEventListener('close', () => controller.abort(), { once: true });
    let locked = false, checking = false, ready = false, issue;
    const inspect = button('查看诊断', () => showIssue(issue));
    const recheck = button('重新检查', () => preflight(issue?.blocker?.code === 'gpu_busy'));
    statusBar.append(notice, inspect, recheck);
    let selectedPreset;
    let selectedCamera = 'fixed';
    const cameraTips = {
        fixed: '镜头固定不动，专注呼吸、眨眼与局部微动，二次元画风最稳不易崩坏',
        push_in: '镜头缓慢平稳推近，聚焦脸部与神态变化，适合情绪特写',
        orbit: '镜头围绕主体轻柔小幅移动，带出画面层次与空间感',
        dynamic: '释放更大肢体、发丝与衣料动态，镜头轻柔跟随动作',
    };
    function pickCamera(id) {
        const modes = config.cameraModes ?? fallbackCapabilities.cameraModes;
        selectedCamera = modes.some(m => m.id === id) ? id : modes[0].id;
        select(cameraGroup, selectedCamera);
    }
    const advanced = el('details');
    advanced.append(el('summary', '', single ? '动作与音效微调' : '高级微调'));
    const drafts = new Map();
    let selected = 1;
    function field(key, label) {
        const row = el('label', 'sdr-field', label);
        const input = el('textarea');
        input.rows = 2;
        input.maxLength = 1800;
        input.oninput = () => drafts.set(selected, { ...drafts.get(selected), [key]: input.value });
        row.append(input);
        advanced.append(row);
        return input;
    }
    const motion = field('motion', '动作词（英文，建议只写一个轻微动作）');
    const sound = field('sound', '音效词（英文，仅环境音）');
    const hasTiers = () => config.videoPresets.some(p => p.tier);
    function pickPreset(id) {
        selectedPreset = config.videoPresets.find(p => p.id === id) ?? config.videoPresets[0];
        if (hasTiers()) {
            select(durations, selectedPreset.durationSec);
            select(preset, selectedPreset.tier);
        } else {
            select(preset, selectedPreset.id);
        }
        estimate.textContent = videoInfo(selectedPreset, single ? 'portrait' : 'landscape');
        sound.parentNode.hidden = !selectedPreset.audio;
    }
    function pickDuration(sec) {
        const match = config.videoPresets.find(p => p.tier === selectedPreset?.tier && p.durationSec === sec)
            ?? config.videoPresets.find(p => p.durationSec === sec);
        if (match) pickPreset(match.id);
    }
    function pickTier(tier) {
        const match = config.videoPresets.find(p => p.tier === tier && p.durationSec === selectedPreset?.durationSec)
            ?? config.videoPresets.find(p => p.tier === tier);
        if (match) pickPreset(match.id);
    }

    function refreshButtons() {
        start.disabled = locked || checking || !ready;
        start.textContent = locked ? '正在提交，请稍候…' : checking ? '正在检查视频服务…' : '▶ 开始生成视频';
        recheck.disabled = checking || locked;
        inspect.hidden = !issue;
    }

    async function preflight(release = false) {
        if (checking || locked || !dialog.open) return;
        checking = true;
        ready = false;
        issue = null;
        notice.textContent = release ? '正在释放显存，稍后自动复查…' : '正在检查视频显存和 MOSS 队列…';
        statusBar.dataset.state = 'checking';
        refreshButtons();
        try {
            if (release) await api.release(controller.signal);
            const report = await api.health(controller.signal, 'video');
            if (!dialog.open) return;
            ready = report.readyForArt === true;
            if (!ready) issue = report;
            else {
                const free = report.gpu?.freeMiB;
                const low = free < (report.requiredFreeMiB ?? 14000);
                statusBar.dataset.state = low ? 'warning' : 'ready';
                notice.textContent = (low ? '需先回收模型显存' : '视频服务就绪') +
                    (Number.isFinite(free) ? ' · 当前可用 ' + free + ' MiB' : '') + '。提交时会自动释放并复查。';
            }
        } catch (error) {
            if (!controller.signal.aborted) issue = error;
        } finally {
            checking = false;
            recheck.textContent = issue?.blocker?.code === 'gpu_busy' ? '释放显存并复查' : '重新检查';
            if (issue) {
                const { message, hint } = issueDetails(issue);
                notice.textContent = message + hint;
                statusBar.dataset.state = 'warning';
            }
            refreshButtons();
        }
    }

    function pick(index) {
        selected = index;
        const panel = comic.panels.find(p => p.index === index);
        if (!single) {
            for (const tile of panels.children) {
                const active = Number(tile.dataset.panel) === index;
                tile.querySelector('.sdr-pick').setAttribute('aria-pressed', String(active));
            }
        }
        motion.value = drafts.get(index)?.motion ?? panel.motion ?? '';
        sound.value = drafts.get(index)?.sound ?? panel.sound ?? '';
    }

    function draw() {
        panels.replaceChildren();
        for (const panel of comic.panels) {
            const tile = single ? panels : el('div', 'sdr-tile');
            const image = el('img');
            image.alt = single ? '竖版单图原图' : '第 ' + panel.index + ' 格原图';
            image.src = assetUrl(panel.url);
            if (single) {
                tile.append(image);
            } else {
                tile.dataset.panel = panel.index;
                const card = button('', () => pick(panel.index), 'sdr-pick');
                const description = el('span', 'sdr-description', panel.visual || panel.shot || comic.scene);
                description.title = description.textContent;
                card.append(image, el('span', 'sdr-badge', '第 ' + panel.index + ' 格'), description);
                tile.append(card);
                panels.append(tile);
            }
            if (config.styles.find(s => s.id === comic.style)?.supportsPanelReroll !== false) {
                tile.append(button(single ? '↻ 重画这图' : '↻ 重画这格', () => {
                    if (!locked && dialog.open) actions.reroll(studio, panel.index);
                }, 'sdr-redraw'));
            }
        }
        pick(selected);
    }

    const start = button('▶ 开始生成视频', () => {
        if (start.disabled || !dialog.open) return;
        const edits = drafts.get(selected);
        actions.video(studio, {
            comicId: comic.comicId, panelIndex: selected, presetId: selectedPreset.id,
            cameraMode: selectedCamera,
            motionOverride: edits?.motion?.trim() || null,
            soundOverride: selectedPreset.audio ? edits?.sound?.trim() || null : null,
        });
    }, 'sdr-primary sdr-start');
    editor.append(statusBar, panels);
    const controls = single ? el('div', 'sdr-video-options') : editor;
    if (single) editor.append(controls);
    controls.append(durationHeading, durations, presetHeading, preset, cameraHeading, cameraGroup, estimate, advanced, start);
    const working = el('div', 'sdr-working');
    const close = dialog.querySelector('.sdr-heading button');
    const studio = {
        dialog, binding,
        get comicId() { return comic.comicId; },
        get settings() { return comic; },
        setCapabilities(value) {
            config = value;
            const cameras = config.cameraModes ?? fallbackCapabilities.cameraModes;
            fillChoices(cameraGroup, cameras.map(m => [m.id, m.label]), pickCamera);
            for (const option of cameraGroup.children) {
                if (cameraTips[option.value]) option.title = cameraTips[option.value];
            }
            pickCamera(selectedCamera);
            if (hasTiers()) {
                const secs = [...new Set(config.videoPresets.map(p => p.durationSec))].sort((a, b) => a - b);
                const tiers = [];
                for (const p of config.videoPresets) {
                    if (!tiers.some(([id]) => id === p.tier)) tiers.push([p.tier, p.tierLabel || p.label]);
                }
                durationHeading.hidden = false;
                durations.hidden = false;
                presetHeading.textContent = '画质与音效';
                fillChoices(durations, secs.map(s => [s, s + ' 秒']), pickDuration);
                fillChoices(preset, tiers, pickTier);
            } else {
                durationHeading.hidden = true;
                durations.hidden = true;
                presetHeading.textContent = '视频档位';
                fillChoices(preset, config.videoPresets.map(p => [p.id, p.label]), pickPreset);
            }
            pickPreset(selectedPreset?.id);
            draw();
        },
        preflight,
        lock(value) {
            editor.inert = locked = value;
            refreshButtons();
        },
        run(job, cancel) {
            const progress = createProgress(cancel);
            close.textContent = '最小化到后台';
            if (job.kind === 'video') {
                const photo = el('img');
                photo.src = assetUrl(comic.panels.find(p => p.index === selected).url);
                photo.alt = single ? '竖版单图' : '第 ' + selected + ' 格';
                working.append(photo);
                editor.hidden = true;
            }
            working.append(progress.node);
            dialog.scrollTop = 0;
            return progress;
        },
        reset(next, rerolled) {
            close.textContent = '关闭';
            working.replaceChildren();
            editor.hidden = false;
            studio.lock(false);
            if (next) {
                comic = next;
                drafts.delete(rerolled);
                draw();
            }
            preflight();
        },
    };
    dialog.append(working, editor);
    studio.setCapabilities(config);
    dialog.showModal();
    preflight();
    return studio;
}
