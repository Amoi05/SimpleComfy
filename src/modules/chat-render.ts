/**
 * 正文中的图片标记渲染。
 *
 * 标记格式： image###提示词,宽x高###      （尺寸可省略，省略时用设置里的默认尺寸）
 * 例：image###masterpiece, 1girl, forest, 832x1216###
 *
 * 正文提示词只用来「定位」和「该位置还没有图时的默认生成词」，永远不改。
 * 一旦这个位置出过图，真正的提示词以该图 md 为准。
 *
 * 一个位置（正文里一个标记）下可以有多个版本（v1、v2…），同一位置可以左右切换查看。
 * 点图片左右两侧切版本，点上 30% 折叠，下 30% 出功能栏，中间全屏，双击用原词重新生成。
 */

import { getSettings } from './config';
import { cancelTask, enqueueTask, findActiveTaskByGroup, getTaskStatus, subscribe as subscribeQueue, type GenTask } from './generation';
import { downloadImageWithMeta, isFullscreenViewerOpen, openFullscreenViewer, type FsItem } from './fullscreen-viewer';
import {
    ensureFavoritesLoaded,
    isFavorite,
    loadImageBlob,
    loadMetaMd,
    parseMdPrompt,
    promptHash,
    removeImageRecord,
    resolveGroup,
    scanImages,
    setVersionToStamp,
    stepVersion,
    toggleFavorite,
    FAVORITES_CHANGED_EVENT,
} from './store';
import { ctx, eventTypes, onEvent } from './st';

/** 通用确认框：确认返回 true，取消/点遮罩返回 false。 */
function confirmDialog(title: string, message: string, danger = false, confirmLabel = '确定'): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        const mask = document.createElement('div');
        mask.className = 'scu-dialog-mask';
        mask.innerHTML = `
            <div class="scu-dialog scu-dialog-sm">
                <div class="scu-dialog-title">${title}</div>
                <div class="scu-dialog-text">${message}</div>
                <div class="scu-row scu-row-end">
                    <button class="scu-btn" data-scu-action="confirm-no">取消</button>
                    <button class="scu-btn ${danger ? 'scu-btn-danger' : 'scu-btn-primary'}" data-scu-action="confirm-yes">${confirmLabel}</button>
                </div>
            </div>
        `;
        let done = false;
        const finish = (val: boolean): void => {
            if (done) {
                return;
            }
            done = true;
            mask.remove();
            resolve(val);
        };
        mask.addEventListener('click', (ev) => {
            const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-scu-action]');
            if (!btn) {
                if (ev.target === mask) {
                    finish(false);
                }
                return;
            }
            finish(btn.dataset.scuAction === 'confirm-yes');
        });
        document.body.appendChild(mask);
    });
}

/** 把某张图存成本地文件（走大图同一套下载规则：webp 附带 md，png 只下 png）。 */
async function downloadImage(stamp: number, ext: string): Promise<void> {
    const present = await scanImages();
    const realExt = present.get(stamp) ?? ext;
    const item: FsItem = {
        stamp,
        ext: realExt,
        load: () => loadImageBlob(stamp, realExt),
    };
    await downloadImageWithMeta(item);
}

/** 读某张图的实际像素尺寸。 */
async function loadMetaSize(stamp: number): Promise<{ width: number; height: number } | null> {
    try {
        const present = await scanImages();
        const ext = present.get(stamp);
        if (!ext) {
            return null;
        }
        const blob = await loadImageBlob(stamp, ext);
        const url = URL.createObjectURL(blob);
        try {
            const img = new Image();
            await new Promise<void>((resolve, reject) => {
                img.onload = () => resolve();
                img.onerror = () => reject(new Error('图片解码失败'));
                img.src = url;
            });
            return { width: img.naturalWidth, height: img.naturalHeight };
        } finally {
            URL.revokeObjectURL(url);
        }
    } catch (err) {
        console.warn('[scu] 读取图片尺寸失败:', stamp, err);
        return null;
    }
}

/** 正文标记正则：image###内容### */
const MARK_RE = /image###([\s\S]*?)###/g;

/** 解析出的标记。 */
export interface ImageMark {
    /** 完整匹配到的原文本。 */
    raw: string;
    /** 提示词（去掉末尾尺寸部分）。 */
    prompt: string;
    /** 宽。 */
    width?: number;
    /** 高。 */
    height?: number;
}

/** 解析标记内容：`prompt,832x1216` 或 `prompt`（保留原始换行）。 */
export function parseMarkBody(body: string): { prompt: string; width?: number; height?: number } {
    const text = body.trim();
    const m = /^(.*?)[,\s]*(\d{2,5})\s*[x×]\s*(\d{2,5})\s*$/is.exec(text);
    if (m) {
        return { prompt: m[1].trim(), width: parseInt(m[2], 10), height: parseInt(m[3], 10) };
    }
    return { prompt: text };
}

/** 提示词末尾的分辨率写法（,832x1216 / 832x1216 / 832×1216）。对话框和生成共用这一个正则。 */
const SIZE_SUFFIX_RE = /[,\s]*(\d{2,5})\s*[x×]\s*(\d{2,5})\s*$/i;

/** 从提示词末尾拆出分辨率；没有返回 {} 和原文。 */
export function splitSize(text: string): { prompt: string; width?: number; height?: number } {
    const m = SIZE_SUFFIX_RE.exec(text.trim());
    if (!m) {
        return { prompt: text.trim() };
    }
    return {
        prompt: text.slice(0, m.index).trim(),
        width: parseInt(m[1], 10),
        height: parseInt(m[2], 10),
    };
}

/** 把分辨率拼到提示词尾部；先剥掉已有的，保证不叠加多个。 */
export function appendSize(prompt: string, width?: number, height?: number): string {
    const base = splitSize(prompt).prompt;
    if (!width || !height) {
        return base;
    }
    return `${base}, ${width}x${height}`;
}

/** 从一段纯文本里切出所有标记。 */
export function parseMarks(text: string): ImageMark[] {
    const out: ImageMark[] = [];
    MARK_RE.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = MARK_RE.exec(text)) !== null) {
        const body = parseMarkBody(m[1]);
        out.push({ raw: m[0], ...body });
    }
    return out;
}

/** 紧凑卡片右下角的修改按钮图标。 */
const CARD_EDIT_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>';

/** 排队/生成中的停止按钮图标（方块）。 */
const CARD_STOP_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>';

/** 删除正文提示词的小 x 图标（灰底白 x 按钮用）。 */
const REMOVE_MARK_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';

/** 建一个图片槽 DOM（未出图状态）。 */
function buildSlot(mark: ImageMark, mesId: number, index: number): HTMLElement {
    const slot = document.createElement('div');
    slot.className = 'scu-img-slot scu-img-empty';
    slot.setAttribute('data-scu-img-slot', `${mesId}-${index}`);
    // scuMarkPrompt = 页面原始正文标记的提示词（不含尺寸、永不被编辑改写），只用来算哈希；
    // scuGenPrompt  = 实际生成/显示的提示词 （初始即正文词+尺寸，编辑后改这份），哈希不受它影响。
    slot.dataset.scuMarkPrompt = mark.prompt;
    slot.dataset.scuGenPrompt = appendSize(mark.prompt, mark.width, mark.height);
    if (mark.width) {
        slot.dataset.scuWidth = String(mark.width);
    }
    if (mark.height) {
        slot.dataset.scuHeight = String(mark.height);
    }
    slot.innerHTML = `
        <div class="scu-img-slot-body"></div>
        <div class="scu-img-empty-body">
            <button class="scu-remove-mark scu-remove-mark-corner" data-scu-action="remove-prompt" title="删除正文中提示词">${REMOVE_MARK_ICON}</button>
            <div class="scu-img-empty-prompt"></div>
            <div class="scu-img-empty-bar">
                <button class="scu-btn scu-btn-primary" data-scu-action="gen-slot">生成</button>
                <button class="scu-btn" data-scu-action="edit-before" title="生成前修改提示词">编辑</button>
                <span class="scu-img-slot-size"></span>
                <span class="scu-hint" data-scu-role="slot-status"></span>
                <button class="scu-img-stop" data-scu-action="stop-slot" title="停止生成">${CARD_STOP_ICON}</button>
            </div>
        </div>
        <div class="scu-card-compact" data-scu-action="gen-slot" title="点击生成">
            <button class="scu-remove-mark scu-remove-mark-corner" data-scu-action="remove-prompt" title="删除正文中提示词">${REMOVE_MARK_ICON}</button>
            <div class="scu-card-compact-prompt"></div>
            <div class="scu-card-compact-foot">
                <span class="scu-card-compact-size"></span>
                <span class="scu-card-compact-status" data-scu-role="slot-status"></span>
                <button class="scu-card-compact-stop" data-scu-action="stop-slot" title="停止生成">${CARD_STOP_ICON}</button>
                <button class="scu-card-compact-edit" data-scu-action="edit-compact" title="修改提示词">${CARD_EDIT_ICON}</button>
            </div>
        </div>
        <div class="scu-card-button-wrap">
            <button class="scu-card-button" data-scu-action="gen-slot">GENERATE</button>
            <button class="scu-remove-mark scu-remove-mark-inline" data-scu-action="remove-prompt" title="删除正文中提示词">${REMOVE_MARK_ICON}</button>
            <span class="scu-hint" data-scu-role="slot-status"></span>
        </div>
    `;
    // 提示词全文显示（保留换行），用 textContent 赋值避免 HTML 注入
    const promptEl = slot.querySelector('.scu-img-empty-prompt');
    if (promptEl) {
        promptEl.textContent = slot.dataset.scuGenPrompt ?? mark.prompt;
    }
    const compactPrompt = slot.querySelector('.scu-card-compact-prompt');
    if (compactPrompt) {
        compactPrompt.textContent = slot.dataset.scuGenPrompt ?? mark.prompt;
    }
    applyCardStyle(slot);
    updateSlotSize(slot);
    // 卡片可能是重建的（酒馆消息 DOM 被重置），若这个位置还有活跃任务，把排队/生成中状态接回来，
    // 否则卡片看起来「变回未排队」，用户会再点一次（虽然入队已查重，但状态显示不该丢）。
    restoreActiveStatus(slot);
    return slot;
}

/** 按设置给卡片换外观（full / compact / button）。 */
function applyCardStyle(slot: HTMLElement): void {
    slot.dataset.scuCard = getSettings().promptCardStyle;
}

/** 当前展示尺寸：优先用槽位记住的，没有就用默认尺寸。 */
function currentSlotSize(slot: HTMLElement): { width: number; height: number } {
    const settings = getSettings();
    const w = slot.dataset.scuWidth ? parseInt(slot.dataset.scuWidth, 10) : 0;
    const h = slot.dataset.scuHeight ? parseInt(slot.dataset.scuHeight, 10) : 0;
    return {
        width: w > 0 ? w : settings.defaultWidth,
        height: h > 0 ? h : settings.defaultHeight,
    };
}

/** 把尺寸写进卡片左下角（始终是具体数字，不写「默认尺寸」）。 */
function updateSlotSize(slot: HTMLElement): void {
    const size = currentSlotSize(slot);
    const text = `${size.width}×${size.height}`;
    const el = slot.querySelector('.scu-img-slot-size');
    if (el) {
        el.textContent = text;
    }
    const compact = slot.querySelector('.scu-card-compact-size');
    if (compact) {
        compact.textContent = text;
    }
}

/** 当前槽位绑定的分组键（正文提示词哈希，恒有值）。 */
function slotHash(slot: HTMLElement): string {
    return promptHash(slot.dataset.scuMarkPrompt ?? '');
}

/** 生成状态文字：传给 renderSlotStatus 的状态种类。 */
type SlotStatusKind = 'idle' | 'queued' | 'running' | 'failed';

/**
 * 按卡片样式（full / compact / button）更新状态文字与生成按钮显隐。
 *
 * - queued / running 时隐藏生成按钮（full/compact），button 样式下 GENERATE 变纯文字。
 * - running 时显示已生成秒数（由调用方每秒刷新）。
 * - failed 时恢复生成按钮，full/compact 在状态行显示原因，button 在按钮右侧显示原因。
 * - idle 清空状态、恢复按钮原始文字。
 */
function renderSlotStatus(slot: HTMLElement, kind: SlotStatusKind, elapsedSec = 0, errorMsg = ''): void {
    const card = slot.dataset.scuCard;
    const busy = kind === 'queued' || kind === 'running';
    const secs = Math.max(0, Math.floor(elapsedSec));
    slot.classList.toggle('scu-img-loading', busy);

    // button 样式：控制 GENERATE 按钮文字/样式，以及右侧状态行
    const btn = slot.querySelector<HTMLButtonElement>('.scu-card-button');
    const fullStatus = slot.querySelector<HTMLElement>('.scu-img-empty-bar [data-scu-role="slot-status"]');
    const compactStatus = slot.querySelector<HTMLElement>('.scu-card-compact-status');

    // full 样式：生成按钮显隐 + 状态行文字
    const fullBar = slot.querySelector<HTMLElement>('.scu-img-empty-bar');
    if (fullBar) {
        fullBar.querySelectorAll<HTMLButtonElement>('[data-scu-action="gen-slot"]').forEach((b) => {
            b.style.display = busy ? 'none' : '';
        });
    }
    // 停止按钮（full 的图标按钮 / compact 的左侧按钮）：只在排队/生成中显示
    // 显示态由 CSS 在 .scu-img-loading 下接管（display:none 默认），这里不用内联 style
    if (fullStatus) {
        if (kind === 'queued') {
            fullStatus.textContent = '排队中';
        } else if (kind === 'running') {
            fullStatus.textContent = `生成中(${secs} s)`;
        } else if (kind === 'failed') {
            fullStatus.textContent = errorMsg || '失败';
        } else {
            fullStatus.textContent = '';
        }
    }

    // compact 样式：分辨率右侧状态行
    if (compactStatus) {
        if (kind === 'queued') {
            compactStatus.textContent = '排队中';
        } else if (kind === 'running') {
            compactStatus.textContent = `生成中(${secs} s)`;
        } else if (kind === 'failed') {
            compactStatus.textContent = errorMsg || '失败';
        } else {
            compactStatus.textContent = '';
        }
    }

    // button 样式：GENERATE 按钮文字替换 + 右侧状态行（失败原因）
    if (btn) {
        if (card === 'button') {
            if (kind === 'queued') {
                btn.textContent = 'IN THE QUEUE...';
                btn.classList.add('scu-card-button-plain');
                btn.disabled = false;
            } else if (kind === 'running') {
                btn.textContent = `GENERATING(${secs} s)`;
                btn.classList.add('scu-card-button-plain');
                btn.disabled = false;
            } else if (kind === 'failed') {
                btn.textContent = 'GENERATE';
                btn.classList.remove('scu-card-button-plain');
                btn.disabled = false;
            } else {
                btn.textContent = 'GENERATE';
                btn.classList.remove('scu-card-button-plain');
                btn.disabled = false;
            }
        } else {
            btn.disabled = busy;
        }
    }
    // button 样式下的状态行（失败原因）在 .scu-card-button-wrap 里的 .scu-hint
    const buttonStatus = slot.querySelector<HTMLElement>('.scu-card-button-wrap [data-scu-role="slot-status"]');
    if (buttonStatus) {
        if (card === 'button') {
            buttonStatus.textContent = kind === 'failed' ? (errorMsg || '失败') : '';
        } else {
            buttonStatus.textContent = '';
        }
    }
    // 状态行小号弱化；失败用红色
    const statusEls = [fullStatus, compactStatus, buttonStatus];
    statusEls.forEach((el) => {
        if (!el) {
            return;
        }
        el.classList.toggle('scu-status-failed', kind === 'failed');
    });

    // 已出图的右上角状态卡片（双击重生成时显示「排队中 / 生成中(x s)」+ 停止按钮）
    const regenStatus = slot.querySelector<HTMLElement>('.scu-img-regen-status');
    const regenText = slot.querySelector<HTMLElement>('.scu-img-regen-text');
    if (regenStatus && regenText) {
        const showRegen = slot.classList.contains('scu-img-has') && busy;
        regenStatus.classList.toggle('scu-regen-open', showRegen);
        if (showRegen) {
            regenText.textContent = kind === 'queued' ? '排队中' : `生成中(${secs} s)`;
        } else {
            regenText.textContent = '';
        }
    }
}

/** 停掉槽位的秒数计时器。 */
function stopSlotTimer(slot: HTMLElement): void {
    const t = slot.dataset.scuTimer;
    if (t) {
        window.clearInterval(parseInt(t, 10));
        delete slot.dataset.scuTimer;
    }
}

/**
 * 把「已有活跃任务」的状态还原到卡片上（排队中 / 生成中(x s)）。
 *
 * 用在两处：点生成时查到已有任务、卡片被重建后重新 build。生成中的秒数从任务的
 * startedAt 起算，接着刚才的进度往下走，不会因为 DOM 重建而从 0 重来。
 */
function resumeSlotStatus(slot: HTMLElement, task: { status: string; startedAt?: number }): void {
    stopSlotTimer(slot);
    if (task.status === 'running' && task.startedAt) {
        const startedAt = task.startedAt;
        const elapsed = (Date.now() - startedAt) / 1000;
        renderSlotStatus(slot, 'running', elapsed);
        const timer = window.setInterval(() => {
            if (!slot.isConnected) {
                stopSlotTimer(slot);
                return;
            }
            renderSlotStatus(slot, 'running', (Date.now() - startedAt) / 1000);
        }, 1000);
        slot.dataset.scuTimer = String(timer);
        return;
    }
    renderSlotStatus(slot, 'queued');
}

/**
 * 队列变化时，按每个任务的最新状态刷新正文里所有卡片（订阅驱动，全局只订阅一次）。
 *
 * 这是「正文卡片 ↔ 队列」的唯一同步入口：任务状态（排队/生成/完成/失败/取消）一变，
 * notify() 就把它推到这里，卡片据此渲染，因此和排队页面（同样订阅 tasks）天然一致。
 */
function refreshAllSlotsFromQueue(list: GenTask[]): void {
    const byId = new Map(list.map((t) => [t.id, t] as const));
    document.querySelectorAll<HTMLElement>('.scu-img-slot').forEach((slot) => {
        const hash = promptHash(slot.dataset.scuMarkPrompt ?? '');
        // 1) 同位置仍有活跃任务（排队/生成中）→ 接回对应状态（秒数由 resumeSlotStatus 的计时器续上）
        const active = findActiveTaskByGroup(hash);
        if (active) {
            slot.dataset.scuTaskId = active.id;
            resumeSlotStatus(slot, active);
            return;
        }
        // 2) 没有活跃任务：若卡片绑过某个任务，按它当前终态刷一次（只刷一次，避免重复出图/重渲染）
        const taskId = slot.dataset.scuTaskId;
        if (!taskId) {
            return;
        }
        const task = byId.get(taskId);
        if (!task) {
            // 任务已被清除（clearFinished）：卡片不再挂着任务，清掉绑定即可
            delete slot.dataset.scuTaskId;
            return;
        }
        if (task.status === 'queued' || task.status === 'running') {
            // 理论上上面 findActive 会命中；这里兜底（例如已请求取消但还没真取消）
            resumeSlotStatus(slot, task);
            return;
        }
        // 终态：done / failed / canceled。用 scuSettledTaskId 记录已处理，避免重复触发。
        if (slot.dataset.scuSettledTaskId === taskId) {
            return;
        }
        slot.dataset.scuSettledTaskId = taskId;
        delete slot.dataset.scuTaskId;
        stopSlotTimer(slot);
        if (task.status === 'done') {
            renderSlotStatus(slot, 'idle');
            void showImageInSlot(slot).then(() => {
                // 出图正常显示出来了才折叠；读图失败退回空卡片就别折
                if (slot.dataset.scuCollapse === '1' && slot.classList.contains('scu-img-has')) {
                    slot.classList.add('scu-img-collapsed');
                }
            });
        } else if (task.status === 'canceled') {
            renderSlotStatus(slot, 'failed', 0, '已取消');
        } else {
            // failed
            const msg = task.error || '失败';
            showGenError(msg);
            renderSlotStatus(slot, 'failed', 0, `失败：${msg}`);
        }
    });
}

/** 设置里「默认尺寸」变了之后，正文里所有没出图的卡片跟着刷新。 */
export function refreshCardStyles(): void {
    applyEmbedMaxHeight();
    document.querySelectorAll<HTMLElement>('.scu-img-slot').forEach((slot) => {
        applyCardStyle(slot);
        updateSlotSize(slot);
    });
}

/** 把「正文图片最大显示高度」写到根元素 CSS 变量，正文图片的 max-height 跟着变。单位为 px。 */
export function applyEmbedMaxHeight(): void {
    const px = getSettings().embedMaxHeight;
    document.documentElement.style.setProperty('--scu-embed-max-h', `${px}px`);
}

/** 按收藏夹状态同步图片框里收藏按钮的图标（实心/空心）与 title。 */
function updateFavBtn(slot: HTMLElement): void {
    const btn = slot.querySelector<HTMLElement>('.scu-img-act-fav');
    if (!btn) {
        return;
    }
    const stamp = slot.dataset.scuStamp ? parseInt(slot.dataset.scuStamp, 10) : 0;
    const fav = stamp > 0 && isFavorite(stamp);
    btn.classList.toggle('scu-fav-on', fav);
    btn.title = fav ? '取消收藏' : '收藏';
    btn.innerHTML = fav ? ICONS.starFilled : ICONS.star;
}

/** 显示「这是第几张 / 共几张」，并按可用性禁用切换按钮。current 是下标。 */
function updateVersionBar(slot: HTMLElement, versions: number[], current: number): void {
    // 挂在图片框上，不是槽体外层：外层是整行宽度，窄图时序号会飘到图外面
    const frame = slot.querySelector('.scu-img-frame') as HTMLElement | null;
    const old = frame?.querySelector('.scu-img-version-count');
    if (!frame || versions.length <= 1) {
        old?.remove();
        return;
    }
    const idx = Math.min(Math.max(current, 0), versions.length - 1);
    const el = old ?? document.createElement('div');
    el.className = 'scu-img-version-count';
    el.textContent = `${idx + 1}/${versions.length}`;
    if (!old) {
        frame.appendChild(el);
    }
}

/** 图标条 SVG（扁平描边）。 */
const ICONS = {
    edit: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20h9"/><path d="M16.5 3.5a2.12 2.12 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>',
    regen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a9 9 0 1 1-2.64-6.36"/><path d="M21 3v6h-6"/></svg>',
    download: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 11 5 5 5-5"/><path d="M5 21h14"/></svg>',
    stop: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="6" y="6" width="12" height="12" rx="2"/></svg>',
    prev: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>',
    next: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>',
    collapse: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m6 15 6-6 6 6"/></svg>',
    fullscreen: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 3H5a2 2 0 0 0-2 2v3"/><path d="M21 8V5a2 2 0 0 0-2-2h-3"/><path d="M3 16v3a2 2 0 0 0 2 2h3"/><path d="M16 21h3a2 2 0 0 0 2-2v-3"/></svg>',
    star: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.3l6.1-.7z"/></svg>',
    starFilled: '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.3l6.1-.7z"/></svg>',
};

/** 已出图时，把图片框整个重建进 body（首次出图、从空态长出图时用）。 */
function buildFrameHtml(url: string): string {
    return `
        <div class="scu-img-frame">
            <img class="scu-img" src="${url}" alt="" draggable="false">
            <div class="scu-img-zone scu-img-zone-prev" data-scu-action="prev-version" title="上一版"><span class="scu-img-zone-icon">${ICONS.prev}</span></div>
            <div class="scu-img-zone scu-img-zone-next" data-scu-action="next-version" title="下一版"><span class="scu-img-zone-icon">${ICONS.next}</span></div>
            <div class="scu-img-zone scu-img-zone-fold" data-scu-action="img-zone-fold" title="折叠"></div>
            <div class="scu-img-zone scu-img-zone-full" data-scu-action="img-zone-full" title="全屏"></div>
            <div class="scu-img-zone scu-img-zone-low" data-scu-action="img-zone-low" title="收起"></div>
            <div class="scu-img-fold" data-scu-action="img-collapse" title="折叠">${ICONS.collapse}</div>
            <div class="scu-img-center-fullscreen" data-scu-action="img-fullscreen" title="全屏">${ICONS.fullscreen}</div>
            <div class="scu-img-regen-status" data-scu-role="regen-status">
                <span class="scu-img-regen-text" data-scu-role="regen-text"></span>
                <button class="scu-img-regen-stop" data-scu-action="stop-slot" title="停止生成">${CARD_STOP_ICON}</button>
            </div>
            <div class="scu-img-actions" data-scu-role="img-actions">
                <button class="scu-img-act scu-img-act-fav" data-scu-action="fav-img" title="收藏">${ICONS.star}</button>
                <button class="scu-img-act" data-scu-action="download-img" title="下载">${ICONS.download}</button>
                <button class="scu-img-act" data-scu-action="regen-slot" title="重新生成">${ICONS.regen}</button>
                <button class="scu-img-act" data-scu-action="open-prompt" title="修改提示词">${ICONS.edit}</button>
                <button class="scu-img-act scu-img-act-danger" data-scu-action="img-delete-menu" title="删除">${REMOVE_MARK_ICON}</button>
            </div>
        </div>
        <div class="scu-img-collapsed-bar" data-scu-action="img-expand">IMAGE</div>
    `;
}

/**
 * 换图：复用现有 <img> 只改 src，不重建 DOM（和大图浮层一个手感）。
 * 换图前用旧图高度把 frame 锁高，新图 onload 后再解开，避免高度塌陷让下方内容上顶。
 * 旧 objectURL 等新图 onload 后才释放，否则中间会白一帧。
 */
function swapFrameImage(slot: HTMLElement, url: string, oldUrl: string): void {
    const frame = slot.querySelector('.scu-img-frame') as HTMLElement | null;
    const img = frame?.querySelector('.scu-img') as HTMLImageElement | null;
    if (!frame || !img) {
        return;
    }
    const prevH = frame.offsetHeight;
    if (prevH > 0) {
        frame.style.minHeight = `${prevH}px`;
    }
    const clearLock = (): void => {
        frame.style.minHeight = '';
    };
    img.addEventListener('load', clearLock, { once: true });
    img.addEventListener('error', clearLock, { once: true });
    img.src = url;
    if (img.complete) {
        clearLock();
    }
    if (oldUrl && oldUrl !== url) {
        window.setTimeout(() => URL.revokeObjectURL(oldUrl), 300);
    }
}

/** 把一个分组的指定版本渲染到槽位里。 */
async function renderVersion(slot: HTMLElement, stamp: number, ext: string, group: { versions: number[]; current: number }): Promise<void> {
    const body = slot.querySelector('.scu-img-slot-body') as HTMLElement | null;
    if (!body) {
        return;
    }
    applyCardStyle(slot);
    await ensureFavoritesLoaded();
    let url: string;
    try {
        const blob = await loadImageBlob(stamp, ext);
        url = URL.createObjectURL(blob);
    } catch (err) {
        // 图被挪走/删掉：整个槽位当作没出过图，退回到「生成」状态，不显示错误。
        console.warn('[scu] 图片已不存在，槽位回退:', stamp, err);
        resetSlotToEmpty(slot);
        return;
    }
    // 切版本/重渲染前不再手工记 resuming：末尾统一用 restoreActiveStatus 按任务状态恢复。
    const oldUrl = slot.dataset.scuSlotUrl ?? '';
    // 已经在显示同一张图：别再换一次 src（新的 objectURL 会触发重解码，视觉上抖一下）。
    // 只更新版本条等状态，不动图片。
    if (slot.dataset.scuStamp === String(stamp) && slot.classList.contains('scu-img-has') && oldUrl) {
        if (oldUrl !== url) {
            URL.revokeObjectURL(url);
        }
        slot.classList.remove('scu-img-loading', 'scu-img-collapsed');
        updateVersionBar(slot, group.versions, group.current);
        updateFavBtn(slot);
        restoreActiveStatus(slot);
        return;
    }
    // 已经有图片框：只换 src，不重建 DOM（序列号、热区、图标条都不动，避免闪一下）
    const reuse = slot.classList.contains('scu-img-has') && !!slot.querySelector('.scu-img-frame');
    slot.dataset.scuSlotUrl = url;
    slot.dataset.scuStamp = String(stamp);
    slot.classList.remove('scu-img-loading', 'scu-img-collapsed');
    slot.classList.add('scu-img-has');
    if (reuse) {
        swapFrameImage(slot, url, oldUrl);
    } else {
        slot.classList.remove('scu-img-empty');
        body.innerHTML = buildFrameHtml(url);
        // 首帧直接把旧 url 释放掉（新 img 是新建的，旧图已不在 DOM 上）
        if (oldUrl && oldUrl !== url) {
            URL.revokeObjectURL(oldUrl);
        }
    }
    stopSlotTimer(slot);
    renderSlotStatus(slot, 'idle');
    updateVersionBar(slot, group.versions, group.current);
    updateFavBtn(slot);
    // 重渲染/重建后若该位置仍在生成中，按任务真实 startedAt 把状态接回来（秒数从任务起点算，不从 0）。
    restoreActiveStatus(slot);
}

/** 释放槽位当前图片的 objectURL。 */
function releaseSlotUrl(slot: HTMLElement): void {
    const url = slot.dataset.scuSlotUrl;
    if (url) {
        URL.revokeObjectURL(url);
        delete slot.dataset.scuSlotUrl;
    }
}

/** 槽位回到「还没出过图」的状态。 */
function resetSlotToEmpty(slot: HTMLElement): void {
    releaseSlotUrl(slot);
    delete slot.dataset.scuStamp;
    slot.classList.remove('scu-img-loading', 'scu-img-has', 'scu-img-collapsed');
    slot.classList.add('scu-img-empty');
    const body = slot.querySelector('.scu-img-slot-body') as HTMLElement | null;
    if (body) {
        body.innerHTML = '';
    }
    stopSlotTimer(slot);
    renderSlotStatus(slot, 'idle');
    const versionCount = slot.querySelector('.scu-img-version-count');
    versionCount?.remove();
    // 重进聊天时槽位会被重建：若这个位置仍有活跃任务（排队/生成中），不能停在 idle，
    // 要按任务状态接回来，否则图还没生完卡片看起来像没点过一样。
    restoreActiveStatus(slot);
}

/** 若该槽位对应位置仍有活跃任务（排队/生成中），把它的状态重新接回卡片；否则什么也不做。 */
function restoreActiveStatus(slot: HTMLElement): void {
    const active = findActiveTaskByGroup(promptHash(slot.dataset.scuMarkPrompt ?? ''));
    if (active) {
        slot.dataset.scuTaskId = active.id;
        resumeSlotStatus(slot, active);
    }
}

/** 按正文提示词哈希刷新槽位显示（显示当前指针那一张）。 */
async function showGroupInSlot(slot: HTMLElement, present?: Map<number, string>): Promise<void> {
    const hash = slotHash(slot);
    const group = await resolveGroup(hash, present);
    if (!group) {
        resetSlotToEmpty(slot);
        return;
    }
    const stamp = group.versions[group.current];
    const ext = present?.get(stamp) ?? (await scanImages()).get(stamp) ?? 'webp';
    await renderVersion(slot, stamp, ext, group);
    markSlotPlaceholders();
}

/** 出图后刷新槽位（新图已写入分组末尾并设为当前）。 */
async function showImageInSlot(slot: HTMLElement): Promise<void> {
    await showGroupInSlot(slot);
}
/**
 * 生成前编辑提示词：只影响本次生成，不改正文。
 * 分辨率直接写在提示词末尾（`,832x1216`）；末尾没有分辨率就用默认尺寸。
 */
function openEditBeforeDialog(slot: HTMLElement): void {
    const current = slot.dataset.scuGenPrompt ?? slot.dataset.scuMarkPrompt ?? '';
    const size0 = currentSlotSize(slot);
    const prefill = appendSize(current, size0.width, size0.height);
    const mask = document.createElement('div');
    mask.className = 'scu-dialog-mask';
    mask.innerHTML = `
        <div class="scu-dialog">
            <div class="scu-dialog-title">修改提示词</div>
            <textarea class="scu-input scu-textarea" rows="8"></textarea>
            <div class="scu-hint">分辨率写在提示词最后：<code>,宽x高</code>（如 <code>,832x1216</code>），不写就用默认尺寸</div>
            <div class="scu-row scu-row-end">
                <button class="scu-btn" data-scu-action="dlg-cancel">取消</button>
                <button class="scu-btn" data-scu-action="dlg-save">保存</button>
                <button class="scu-btn scu-btn-danger" data-scu-action="dlg-gen">保存并生成</button>
            </div>
        </div>
    `;
    const ta = mask.querySelector('textarea') as HTMLTextAreaElement;
    ta.value = prefill;
    document.body.appendChild(mask);
    ta.focus();

    mask.addEventListener('click', (ev) => {
        const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-scu-action]');
        if (!btn) {
            if (ev.target === mask) {
                mask.remove();
            }
            return;
        }
        const act = btn.dataset.scuAction;
        if (act === 'dlg-cancel') {
            mask.remove();
            return;
        }
        const value = ta.value.trim();
        if (!value) {
            return;
        }
        const size = splitSize(value);
        applyEditedPrompt(slot, value, size);
        mask.remove();
        if (act === 'dlg-gen') {
            startSlotGeneration(slot, null);
        }
    });
}

/** 把编辑后的提示词写进槽位显示（不生成）。只改生成用的 scuGenPrompt，不动哈希基准 scuMarkPrompt。 */
function applyEditedPrompt(slot: HTMLElement, prompt: string, size: { width?: number; height?: number }): void {
    slot.dataset.scuGenPrompt = prompt;
    if (size.width && size.height) {
        slot.dataset.scuWidth = String(size.width);
        slot.dataset.scuHeight = String(size.height);
    } else {
        delete slot.dataset.scuWidth;
        delete slot.dataset.scuHeight;
    }
    const promptEl = slot.querySelector('.scu-img-empty-prompt');
    if (promptEl) {
        promptEl.textContent = prompt;
    }
    const compactPrompt = slot.querySelector('.scu-card-compact-prompt');
    if (compactPrompt) {
        compactPrompt.textContent = prompt;
    }
    updateSlotSize(slot);
}

/**
 * 弹出提示词编辑框，改词后重新生成（新图仍归到同一位置，版本号 +1）。
 * 提示词优先取当前图 md 里的；md 缺失时退回正文标记里的提示词。
 * 分辨率以提示词末尾写的为准（预填当前图的宽高）。
 */
async function openPromptDialog(slot: HTMLElement): Promise<void> {
    const stamp = slot.dataset.scuStamp ? parseInt(slot.dataset.scuStamp, 10) : 0;
    let current = slot.dataset.scuGenPrompt ?? slot.dataset.scuMarkPrompt ?? '';
    let curW = slot.dataset.scuWidth ?? '';
    let curH = slot.dataset.scuHeight ?? '';
    if (stamp > 0) {
        const md = await loadMetaMd(stamp);
        const fromMd = md ? parseMdPrompt(md) : null;
        if (fromMd) {
            current = fromMd;
        }
        if (!curW || !curH) {
            const size = await loadMetaSize(stamp);
            if (size) {
                curW = String(size.width);
                curH = String(size.height);
            }
        }
    }
    const fallback = currentSlotSize(slot);
    const size0 = curW && curH ? { width: parseInt(curW, 10), height: parseInt(curH, 10) } : fallback;
    const prefill = appendSize(current, size0.width, size0.height);

    const mask = document.createElement('div');
    mask.className = 'scu-dialog-mask';
    mask.innerHTML = `
        <div class="scu-dialog">
            <div class="scu-dialog-title">修改提示词</div>
            <textarea class="scu-input scu-textarea" rows="5"></textarea>
            <div class="scu-hint">分辨率写在提示词最后：<code>,宽x高</code>（如 <code>,832x1216</code>），不写就用默认尺寸</div>
            <div class="scu-row scu-row-end">
                <button class="scu-btn" data-scu-action="dlg-cancel">取消</button>
                <button class="scu-btn scu-btn-primary" data-scu-action="dlg-regen">重新生成</button>
            </div>
        </div>
    `;
    const ta = mask.querySelector('textarea') as HTMLTextAreaElement;
    ta.value = prefill;
    document.body.appendChild(mask);
    ta.focus();

    mask.addEventListener('click', (ev) => {
        const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-scu-action]');
        if (!btn) {
            if (ev.target === mask) {
                mask.remove();
            }
            return;
        }
        if (btn.dataset.scuAction === 'dlg-cancel') {
            mask.remove();
            return;
        }
        if (btn.dataset.scuAction === 'dlg-regen') {
            const value = ta.value.trim();
            if (!value) {
                return;
            }
            const size = splitSize(value);
            if (size.width && size.height) {
                slot.dataset.scuWidth = String(size.width);
                slot.dataset.scuHeight = String(size.height);
            } else {
                delete slot.dataset.scuWidth;
                delete slot.dataset.scuHeight;
            }
            mask.remove();
            startSlotGeneration(slot, value);
        }
    });
}

/** 轻提示：优先走酒馆 toastr。 */
function showWarnToast(msg: string): void {
    try {
        const t = window.toastr;
        if (typeof t?.warning === 'function') {
            t.warning(msg);
            return;
        }
    } catch {
        /* ignore */
    }
    console.warn('[scu]', msg);
}

/** 生成失败弹个错误提示：走酒馆 toastr，退回浏览器原生 alert。 */
function showGenError(msg: string): void {
    const text = `生成失败：${msg}`;
    try {
        const t = window.toastr;
        if (typeof t?.error === 'function') {
            t.error(text);
            return;
        }
    } catch {
        /* ignore */
    }
    window.alert(text);
}

/**
 * 按 groupHash 找当前 DOM 里活着的槽位。
 *
 * 卡片可能被酒馆随时重建（消息 DOM 重置），而任务的回调是入队时绑好的，
 * 里面捕获的旧 slot 早已脱离 DOM，直接操作它 = 界面上什么都不会变（打断后卡在「生成中」就是这个原因）。
 * 回调里一律先取一次当前活着的槽位。
 */
function liveSlot(hash: string, fallback: HTMLElement): HTMLElement {
    if (fallback.isConnected) {
        return fallback;
    }
    for (const s of document.querySelectorAll<HTMLElement>('.scu-img-slot')) {
        if (promptHash(s.dataset.scuMarkPrompt ?? '') === hash) {
            return s;
        }
    }
    return fallback;
}

/**
 * 触发某个槽位的生成。同一位置重生成会沿用原 id，版本号自动 +1。
 *
 * 提示词末尾带分辨率的按那个分辨率走；没带就用槽位记住的尺寸，再没有就交给默认尺寸。
 * slotPrompt 为 null 表示直接用槽位里存的提示词（正文词或编辑后保存的词）。
 */
function startSlotGeneration(slot: HTMLElement, slotPrompt: string | null): void {
    // 正在排队/生成中：再次点击视为「停止」（排队直接取消、生成中弹确认）
    if (slot.classList.contains('scu-img-loading')) {
        void stopSlot(slot);
        return;
    }
    const raw = slotPrompt ?? slot.dataset.scuGenPrompt ?? slot.dataset.scuMarkPrompt ?? '';
    if (!raw.trim()) {
        return;
    }
    const tail = splitSize(raw);
    let width = tail.width ?? (slot.dataset.scuWidth ? parseInt(slot.dataset.scuWidth, 10) : undefined);
    let height = tail.height ?? (slot.dataset.scuHeight ? parseInt(slot.dataset.scuHeight, 10) : undefined);
    if (!tail.width || !tail.height) {
        width = undefined;
        height = undefined;
    }
    // 哈希只认正文原始词，编辑提示词不会改变分组，历史版本不丢。
    const hash = promptHash(slot.dataset.scuMarkPrompt ?? '');
    // 勾了「生成后自动折叠」，且这次是从生图卡片长成图（生成前槽位还没图）→ 标记出图后折叠。
    // 已经出过图的槽位重生成/双击重生成时槽位已是 scu-img-has，不折叠。
    delete slot.dataset.scuCollapse;
    if (getSettings().collapseAfterGen && !slot.classList.contains('scu-img-has')) {
        slot.dataset.scuCollapse = '1';
    }
    // 查重 + 入队原子完成；命中已有活跃任务（duplicate）时用那个任务 id 把状态接回卡片。
    const result = enqueueTask({
        prompt: raw,
        width,
        height,
        groupHash: hash,
    });
    if (!result) {
        // 预检失败：没选工作流
        showWarnToast('未选择工作流');
        return;
    }
    // 无论新建还是查重命中，都把任务 id 写回卡片（同步完成，无竞态窗口）。
    slot.dataset.scuTaskId = result.id;
    const active = findActiveTaskByGroup(hash);
    if (active) {
        // 用订阅拿到的最新状态接回卡片（排队中 / 生成中(x s)）
        resumeSlotStatus(slot, active);
        return;
    }
    stopSlotTimer(slot);
    // 刚提交时还处在排队阶段：先显示「排队中」，隐藏生成按钮
    renderSlotStatus(slot, 'queued');
}


/**
 * 停止某个槽位的生成。
 * 排队中 → 直接取消，不弹确认；生成中 → 弹确认框，确认后打断。
 */
async function stopSlot(slot: HTMLElement): Promise<void> {
    const hash = promptHash(slot.dataset.scuMarkPrompt ?? '');
    // 卡片可能被重建过、taskId 还没补回来，用 hash 兜底找回当前活跃任务
    const taskId = slot.dataset.scuTaskId || findActiveTaskByGroup(hash)?.id || '';
    if (!taskId) {
        return;
    }
    const status = getTaskStatus(taskId);
    if (status === 'running') {
        const ok = await confirmDialog('停止生成？', '当前图片正在生成，停止后本次结果会丢弃，无法恢复。');
        if (!ok) {
            return;
        }
    }
    // 生成中的取消是异步的（要等下一次轮询才真正中断），这里先立刻把卡片切成「已取消」，
    // 免得用户点完打断后卡片还停在「生成中」、点不动，误以为卡死。
    // 后续真正变 canceled 时由队列订阅刷新卡片（避免重复渲染）。
    const s = liveSlot(hash, slot);
    stopSlotTimer(s);
    renderSlotStatus(s, 'failed', 0, '已取消');
    try {
        await cancelTask(taskId);
    } catch (err) {
        console.warn('[scu] 停止生成失败:', err);
    }
}

/**
 * 从聊天数据里删除当前槽位对应的正文标记 `image###...###`（真正改 mes 内容）。
 * 逐个标记单独比对（不跨段），找到第一个内部含 scuMarkPrompt 的标记整段删掉；失败返回 false。
 * 只改数据 + 存盘 + 重渲染该楼层，不碰其它节点。
 */
async function deleteMarkFromChat(slot: HTMLElement): Promise<boolean> {
    const c = ctx();
    const rawId = slot.dataset.scuImgSlot ?? '';
    const mesId = parseInt(rawId.split('-')[0] ?? '-1', 10);
    const markPrompt = slot.dataset.scuMarkPrompt ?? '';
    const chat = c?.chat;
    if (!c || !Array.isArray(chat) || mesId < 0 || mesId >= chat.length || !markPrompt) {
        return false;
    }
    const msg = chat[mesId];
    const mes = msg?.mes ?? '';
    // 逐段扫描每个 image###...###（惰性单段匹配），不能用一个跨段的正则去套提示词，
    // 否则提示词和后面某段的提示词相近时会把中间夹着的其它标记一起吞掉。
    const segRe = /image###[\s\S]*?###/gi;
    let hit: { start: number; end: number } | null = null;
    let m: RegExpExecArray | null;
    while ((m = segRe.exec(mes)) !== null) {
        if (m[0].includes(markPrompt)) {
            hit = { start: m.index, end: m.index + m[0].length };
            break;
        }
    }
    if (!hit) {
        return false;
    }
    const next = mes.slice(0, hit.start) + mes.slice(hit.end);
    msg.mes = next;
    try {
        void c.saveChat?.();
        // 用 MESSAGE_EDITED 让酒馆重绘该楼层：TT 里 updateMessageBlock() 实测会抛
        // "reading 'role'"，不能依赖它；emit 事件后酒馆按新 mes 重渲染，槽位自然消失。
        const types = c.eventTypes ?? c.event_types;
        const evt = types?.MESSAGE_EDITED;
        if (evt) {
            c.eventSource?.emit?.(evt, mesId);
        }
    } catch (err) {
        console.warn('[scu] 删除正文提示词后存盘失败:', err);
    }
    return true;
}

/**
 * 未出图卡片的小 x：删除正文标记（没图，只删 mes 里的提示词段）。
 * 受设置 confirmDeletePrompt 控制是否弹窗。
 */
async function removePromptOnly(slot: HTMLElement): Promise<void> {
    if (getSettings().confirmDeletePrompt) {
        const ok = await confirmDialog('确认删除正文中提示词？（无可恢复备份）', '', true, '确认删除');
        if (!ok) {
            return;
        }
    }
    const ok = await deleteMarkFromChat(slot);
    if (ok) {
        // 标记已从数据里删掉，DOM 里这个槽位也跟着消失
        slot.remove();
        markSlotPlaceholders();
    }
}

/**
 * 多选一确认框：返回选中的 action（点取消 / 遮罩返回 null）。
 * rows 是「每行的选项 action 列表」，可按行排布。每个 action 的样式/文案从 choices 里查。
 * 未在 choices 里出现、但标了 action='cancel' 的条目会走取消样式。
 */
function threeChoiceDialog(
    title: string,
    message: string,
    choices: Array<{ action: string; label: string; danger?: boolean; primary?: boolean }>,
    rows?: string[][],
): Promise<string | null> {
    return new Promise<string | null>((resolve) => {
        const mask = document.createElement('div');
        mask.className = 'scu-dialog-mask';
        const byAction = new Map(choices.map((ch) => [ch.action, ch]));
        const layout: string[][] = rows ?? [choices.map((ch) => ch.action)];
        const rowHtml = layout
            .map((row) => {
                const btns = row
                    .map((action) => {
                        const ch = byAction.get(action);
                        if (!ch) {
                            return '';
                        }
                        const cls = ch.primary ? 'scu-btn-primary' : ch.danger ? 'scu-btn-danger' : '';
                        return `<button class="scu-btn ${cls}" data-scu-choice="${ch.action}">${ch.label}</button>`;
                    })
                    .join('');
                return `<div class="scu-dialog-choices">${btns}</div>`;
            })
            .join('');
        mask.innerHTML = `
            <div class="scu-dialog scu-dialog-sm">
                <div class="scu-dialog-title">${title}</div>
                ${message ? `<div class="scu-dialog-text">${message}</div>` : ''}
                ${rowHtml}
            </div>
        `;
        let done = false;
        const finish = (val: string | null): void => {
            if (done) {
                return;
            }
            done = true;
            mask.remove();
            resolve(val);
        };
        mask.addEventListener('click', (ev) => {
            const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-scu-choice]');
            if (!btn) {
                if (ev.target === mask) {
                    finish(null);
                }
                return;
            }
            const val = btn.dataset.scuChoice ?? '';
            finish(val === 'cancel' ? null : val);
        });
        document.body.appendChild(mask);
    });
}

/** 删除当前槽位这一张（不弹确认）；删完按剩余版本刷新，删空则退回未出图状态。 */
async function deleteCurrentImageNoConfirm(slot: HTMLElement): Promise<void> {
    const stamp = slot.dataset.scuStamp ? parseInt(slot.dataset.scuStamp, 10) : 0;
    if (!stamp) {
        return;
    }
    if (isFavorite(stamp)) {
        showWarnToast('这张图已收藏，取消收藏后才能删除');
        return;
    }
    try {
        const present = await scanImages();
        const ext = present.get(stamp) ?? 'webp';
        await removeImageRecord(stamp, ext);
        releaseSlotUrl(slot);
        delete slot.dataset.scuStamp;
        await showGroupInSlot(slot);
    } catch (err) {
        console.warn('[scu] 删除图片失败:', stamp, err);
    }
}

/**
 * 图片菜单的「删除」按钮：弹窗一行四选一，统一处理所有删除类操作。
 *   - 当前图片：只删这张图片本体，正文标记保留（分组没版本了就退回未出图）
 *   - 提示词：只删正文标记，图片与图库记录保留
 *   - 全部：删正文标记 + 删图片本体
 *   - 取消
 */
async function openImageDeleteMenu(slot: HTMLElement): Promise<void> {
    const choice = await threeChoiceDialog(
        '要删除什么？',
        '当前图片 = 删除该图本地存储；提示词 = 删正文提示词，图片仍可在图库查看；全部 = 提示词与图片都删。',
        [
            { action: 'delete', label: '当前图片', danger: false },
            { action: 'remove-prompt-keep', label: '提示词', danger: false },
            { action: 'remove-prompt-drop', label: '全部', danger: false },
            { action: 'cancel', label: '取消', primary: true },
        ],
    );
    if (!choice) {
        return;
    }
    if (choice === 'delete') {
        await deleteCurrentImageNoConfirm(slot);
        return;
    }
    if (choice === 'remove-prompt-keep') {
        // 只删正文标记，图片与分组记录都不动
        const ok = await deleteMarkFromChat(slot);
        if (ok) {
            slot.remove();
            markSlotPlaceholders();
        }
        return;
    }
    if (choice === 'remove-prompt-drop') {
        // 删正文标记 + 删图片本体
        const stamp = slot.dataset.scuStamp ? parseInt(slot.dataset.scuStamp, 10) : 0;
        if (stamp && isFavorite(stamp)) {
            showWarnToast('这张图已收藏，取消收藏后才能删除');
            return;
        }
        try {
            await deleteMarkFromChat(slot);
        } catch (err) {
            console.warn('[scu] 删除正文提示词失败:', err);
        }
        if (stamp) {
            try {
                const present = await scanImages();
                const ext = present.get(stamp) ?? 'webp';
                await removeImageRecord(stamp, ext);
            } catch (err) {
                console.warn('[scu] 删除图片失败:', stamp, err);
            }
        }
        slot.remove();
        markSlotPlaceholders();
    }
}

/** 用当前这张图的原提示词直接重新生成一张（不弹框）。 */
async function regenCurrentImage(slot: HTMLElement): Promise<void> {
    const stamp = slot.dataset.scuStamp ? parseInt(slot.dataset.scuStamp, 10) : 0;
    if (!stamp) {
        return;
    }
    let prompt = slot.dataset.scuGenPrompt ?? slot.dataset.scuMarkPrompt ?? '';
    const w = slot.dataset.scuWidth ?? '';
    const h = slot.dataset.scuHeight ?? '';
    let size: { width?: number; height?: number } = {};
    try {
        const md = await loadMetaMd(stamp);
        const fromMd = md ? parseMdPrompt(md) : null;
        if (fromMd) {
            prompt = fromMd;
        }
        if (w && h) {
            size = { width: parseInt(w, 10), height: parseInt(h, 10) };
        } else {
            const real = await loadMetaSize(stamp);
            if (real) {
                size = real;
            }
        }
    } catch (err) {
        console.warn('[scu] 读取原图提示词失败，退回正文提示词:', stamp, err);
    }
    if (!prompt) {
        return;
    }
    const next = appendSize(prompt, size.width, size.height);
    if (size.width && size.height) {
        slot.dataset.scuWidth = String(size.width);
        slot.dataset.scuHeight = String(size.height);
    }
    startSlotGeneration(slot, next);
}


/** 折叠 / 展开图片。 */
function toggleCollapse(slot: HTMLElement): void {
    slot.classList.toggle('scu-img-collapsed');
    // 折叠后菜单没意义了，收起
    const frame = slot.querySelector<HTMLElement>('.scu-img-frame');
    frame?.removeAttribute('data-scu-actions-open');
}

/** 是否触屏设备（手机）：用指针能力判断，比 UA 稳。 */
function isTouchDevice(): boolean {
    return window.matchMedia('(hover: none), (pointer: coarse)').matches;
}

/** 手机端：开关菜单（含顶部收起按钮）。状态位挂在 frame 上，CSS 用 data-scu-actions-open 控制显隐。桌面用 hover，不走这里。 */
function toggleActionsMenu(slot: HTMLElement): void {
    if (!isTouchDevice()) {
        return;
    }
    const frame = slot.querySelector<HTMLElement>('.scu-img-frame');
    if (!frame) {
        return;
    }
    frame.toggleAttribute('data-scu-actions-open');
}

/**
 * 收集某位置全部版本，供全屏查看器用。
 * 只收集 stamp + 懒 load 回调（对齐图库 openViewer），打开浮层时不等读图；
 * 浮层显示到哪张才读哪张，避免多版本时打开前串行读所有原图导致的卡顿。
 */
async function collectSlotVersions(slot: HTMLElement): Promise<{ items: FsItem[]; index: number }> {
    const hash = slotHash(slot);
    const present = await scanImages();
    const group = await resolveGroup(hash, present);
    const currentStamp = slot.dataset.scuStamp ? parseInt(slot.dataset.scuStamp, 10) : 0;
    const currentUrl = slot.dataset.scuSlotUrl ?? '';
    if (!group) {
        return { items: currentUrl ? [{ stamp: currentStamp, url: currentUrl }] : [], index: 0 };
    }
    const items: FsItem[] = [];
    let index = 0;
    for (const stamp of group.versions) {
        const ext = present.get(stamp);
        if (!ext) {
            continue;
        }
        if (stamp === currentStamp) {
            index = items.length;
        }
        items.push({
            stamp,
            ext,
            // 当前显示的那张直接复用槽位已有的 objectURL，其它版本进浮层后再懒读
            url: stamp === currentStamp && currentUrl ? currentUrl : undefined,
            load: stamp === currentStamp && currentUrl ? undefined : () => loadImageBlob(stamp, ext),
            prompt: async () => {
                const md = await loadMetaMd(stamp);
                return (md ? parseMdPrompt(md) : null) ?? slot.dataset.scuGenPrompt ?? slot.dataset.scuMarkPrompt ?? '';
            },
        });
    }
    return { items, index };
}

let lastMidClick = 0;

/**
 * 全屏看图：先从槽位里弹出一张图片副本，过渡到全屏尺寸后再挂查看器。
 * 放在 body 上是为了不受消息区 overflow 裁剪。
 *
 * 时序优化：版本列表改为懒加载（collectSlotVersions 只读目录、不读原图），
 * 提前收集，ghost 放大动画结束时浮层已就绪，不再等读图 → 打开不再顿一下。
 */
async function openSlotFullscreen(slot: HTMLElement): Promise<void> {
    if (isFullscreenViewerOpen()) {
        return;
    }
    const currentUrl = slot.dataset.scuSlotUrl;
    const imgEl = slot.querySelector('.scu-img') as HTMLImageElement | null;
    if (!currentUrl || !imgEl) {
        return;
    }
    // 先收集版本（只读目录，很快），别在动画结束后再等读图
    const collected = await collectSlotVersions(slot);
    if (!collected.items.length) {
        return;
    }
    const from = imgEl.getBoundingClientRect();
    const ghost = document.createElement('img');
    ghost.src = currentUrl;
    ghost.className = 'scu-fs-ghost';
    Object.assign(ghost.style, {
        left: `${from.left}px`,
        top: `${from.top}px`,
        width: `${from.width}px`,
        height: `${from.height}px`,
    });
    Object.assign(ghost.dataset, { scuFromLeft: String(from.left), scuFromTop: String(from.top), scuFromW: String(from.width), scuFromH: String(from.height) });
    document.body.appendChild(ghost);
    const to = ghost.getBoundingClientRect();
    Object.assign(ghost.style, {
        left: `${to.left}px`,
        top: `${to.top}px`,
        width: `${to.width}px`,
        height: `${to.height}px`,
    });
    const hash = slotHash(slot);
    openFullscreenViewer({
        items: collected.items,
        index: collected.index,
        loop: true,
        fromRect: from,
        // 大图里翻到最后那张，退出后正文也跟着显示它
        onClose: (stamp) => {
            void (async () => {
                try {
                    const moved = await setVersionToStamp(hash, stamp);
                    if (moved) {
                        await showGroupInSlot(slot);
                    }
                } catch (err) {
                    console.warn('[scu] 同步大图当前版本失败:', err);
                }
            })();
        },
        onDelete: async (stamp, ext) => {
            await removeImageRecord(stamp, ext);
            releaseSlotUrl(slot);
            delete slot.dataset.scuStamp;
            await showGroupInSlot(slot);
        },
    });
    // ghost 只做放大过渡残影，浮层淡入后移除
    window.setTimeout(() => ghost.remove(), 180);
}



/** 收集 mesText 下所有文本节点（按文档顺序），用于跨节点定位。 */
function collectTextNodes(root: Node): Text[] {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const out: Text[] = [];
    let n: Node | null;
    while ((n = walker.nextNode()) !== null) {
        out.push(n as Text);
    }
    return out;
}

/**
 * 在文本节点数组里，把 [start, end) 这个「整体字符偏移区间」映射成
 * 具体的 {node, offset} 起点/终点。
 */
function locate(nodes: Text[], offset: number): { node: Text; offset: number } | null {
    let acc = 0;
    for (const node of nodes) {
        const len = node.nodeValue?.length ?? 0;
        if (offset <= acc + len) {
            return { node, offset: offset - acc };
        }
        acc += len;
    }
    return null;
}

/**
 * 处理单个消息元素：把标记替换成槽位。
 *
 * 标记可能横跨多个文本节点（正文里换行会被渲染成 <br>，把一段提示词切成好几截），
 * 所以先用整段 textContent 匹配出区间，再用 Range 把整个区间删掉换成槽位。
 */
function renderMessage(mes: HTMLElement): void {
    const mesText = mes.querySelector('.mes_text');
    if (!mesText || !/image###/.test(mesText.textContent ?? '')) {
        return;
    }
    const mesId = parseInt(mes.getAttribute('mesid') ?? '-1', 10);

    // 反复处理：每次找到第一个可匹配的标记，替换后再从头找，直到没有。
    // 上限防止死循环（比如标记内容异常）。
    for (let guard = 0; guard < 50; guard++) {
        const nodes = collectTextNodes(mesText);
        const full = nodes.map((n) => n.nodeValue ?? '').join('');
        MARK_RE.lastIndex = 0;
        const m = MARK_RE.exec(full);
        if (!m) {
            break;
        }
        const start = m.index;
        const end = start + m[0].length;

        const from = locate(nodes, start);
        const toBoundary = locate(nodes, end);
        if (!from || !toBoundary) {
            break;
        }

        const range = document.createRange();
        range.setStart(from.node, from.offset);
        range.setEnd(toBoundary.node, toBoundary.offset);

        const body = parseMarkBody(m[1]);
        const slot = buildSlot({ raw: m[0], ...body }, mesId, guard);
        range.deleteContents();
        range.insertNode(slot);
    }
}

/** 扫描全部消息并渲染。 */
export function renderAllMessages(): void {
    try {
        document.querySelectorAll('.mes').forEach((el) => {
            try {
                renderMessage(el as HTMLElement);
            } catch (err) {
                console.error('[scu] 渲染消息失败:', err);
            }
        });
        void restoreSlotImages();
    } catch (err) {
        console.error('[scu] 扫描消息失败:', err);
    }
}

/** 对已渲染槽位，按正文提示词哈希找回已有图片。 */
async function restoreSlotImages(): Promise<void> {
    try {
        // 已在恢复中的槽位不再重复入列：renderAllMessages 会被多个 setTimeout 反复调用，
        // 而 renderVersion 要 await 读图才设 scuStamp，若不加这个标记，
        // 上一轮还没设 stamp 时下一轮又会把同一个槽位拉进来 → 多轮并发渲染同一槽位 → 闪图。
        const slots = [...document.querySelectorAll<HTMLElement>('.scu-img-slot')].filter(
            (s) => !s.dataset.scuStamp && !s.dataset.scuRestoring,
        );
        if (!slots.length) {
            return;
        }
        const present = await scanImages();
        if (!present.size) {
            return;
        }
        for (const slot of slots) {
            if (slot.dataset.scuStamp || slot.dataset.scuRestoring) {
                continue;
            }
            if (!slot.dataset.scuMarkPrompt) {
                continue;
            }
            slot.dataset.scuRestoring = '1';
            try {
                await showGroupInSlot(slot, present);
            } finally {
                delete slot.dataset.scuRestoring;
            }
        }
    } catch (err) {
        console.warn('[scu] 恢复槽位图片失败:', err);
    }
}

let delegated = false;

/**
 * 图被删掉后重新同步正文槽位：把还挂着已删图的槽位重新解析一遍。
 * 分组还在就显示剩下的版本，分组空了就退回「未出图」。
 */
export async function resyncSlots(): Promise<void> {
    try {
        const slots = [...document.querySelectorAll<HTMLElement>('.scu-img-slot.scu-img-has')];
        if (!slots.length) {
            return;
        }
        const present = await scanImages();
        for (const slot of slots) {
            const stamp = slot.dataset.scuStamp ? parseInt(slot.dataset.scuStamp, 10) : 0;
            // 图还在就跳过，避免无谓的重渲染（objectURL 一换会闪）
            if (stamp && present.has(stamp)) {
                continue;
            }
            releaseSlotUrl(slot);
            delete slot.dataset.scuStamp;
            await showGroupInSlot(slot, present);
        }
        markSlotPlaceholders();
    } catch (err) {
        console.warn('[scu] 同步槽位失败:', err);
    }
}

/** 全局点击委托：处理槽位的生成、版本切换、打开提示词框。 */
function bindDelegation(): void {
    if (delegated) {
        return;
    }
    delegated = true;
    document.addEventListener('dblclick', (ev) => {
        // 双击图片任意位置：用原提示词重新发一次生成请求
        const frame = (ev.target as HTMLElement).closest<HTMLElement>('.scu-img-frame');
        if (!frame) {
            return;
        }
        const slot = frame.closest<HTMLElement>('.scu-img-slot');
        if (!slot) {
            return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        lastMidClick = 0;
        if (slot.classList.contains('scu-img-loading')) {
            return;
        }
        // 晃动一下作为「已收到，开始重生成」的反馈
        frame.classList.remove('scu-img-regen-shake');
        void frame.offsetWidth;
        frame.classList.add('scu-img-regen-shake');
        window.setTimeout(() => frame.classList.remove('scu-img-regen-shake'), 200);
        void regenCurrentImage(slot);
    }, true);
    document.addEventListener('click', (ev) => {
        // 点图片框（.scu-img-frame）之外的任意位置：收起所有已打开的图片浮层。
        // 图片框内的点击（折叠/全屏热区、按钮、菜单、下方空白）交由下面的分发处理，不在这里收。
        const insideOverlay = (ev.target as HTMLElement).closest<HTMLElement>('.scu-img-frame');
        if (!insideOverlay) {
            document.querySelectorAll<HTMLElement>('.scu-img-frame[data-scu-actions-open]').forEach((f) => {
                f.removeAttribute('data-scu-actions-open');
            });
        }
        const target = (ev.target as HTMLElement).closest<HTMLElement>('[data-scu-action]');
        if (!target) {
            return;
        }
        const action = target.dataset.scuAction;
        const slot = target.closest<HTMLElement>('.scu-img-slot');
        if (!slot) {
            return;
        }
        if (action === 'gen-slot') {
            startSlotGeneration(slot, null);
            return;
        }
        if (action === 'stop-slot') {
            // compact 卡片整个是 gen-slot 热区，停止按钮必须拦下，避免又触发一次生成
            ev.stopPropagation();
            void stopSlot(slot);
            return;
        }
        if (action === 'edit-before') {
            openEditBeforeDialog(slot);
            return;
        }
        if (action === 'edit-compact') {
            openEditBeforeDialog(slot);
            return;
        }
        if (action === 'open-prompt') {
            void openPromptDialog(slot);
            return;
        }
        if (action === 'img-collapse') {
            toggleCollapse(slot);
            return;
        }
        if (action === 'img-zone-fold' || action === 'img-zone-full') {
            // 中间 72% 宽的两块热区：
            //   按钮未显示时 → 点一下只显示按钮（不折叠、不进全屏）
            //   按钮已显示时 → 折叠区(img-zone-fold)折叠；全屏区(img-zone-full)进全屏
            // 单击与双击区分：ev.detail 为 1 时延时 230ms 确认，dblclick 会把 lastMidClick 清 0 取消掉。
            if (ev.detail >= 2) {
                return;
            }
            const frame = target.closest<HTMLElement>('.scu-img-frame');
            if (!frame) {
                return;
            }
            const act = action;
            const slotRef = slot;
            const now = Date.now();
            lastMidClick = now;
            window.setTimeout(() => {
                if (lastMidClick !== now) {
                    return;
                }
                // 按钮是否处于"已显示"状态：
                //   手机 → data-scu-actions-open 属性（点热区 toggle 出来）
                //   桌面 → 按钮本身已被 CSS 显示（hover/focus-within 让它 display:flex）
                const foldBtn = frame.querySelector<HTMLElement>('.scu-img-fold');
                const btnShown = !!foldBtn && getComputedStyle(foldBtn).display !== 'none';
                const open = frame.hasAttribute('data-scu-actions-open') || btnShown;
                if (!open) {
                    toggleActionsMenu(slotRef);
                    return;
                }
                if (act === 'img-zone-fold') {
                    toggleCollapse(slotRef);
                    return;
                }
                void openSlotFullscreen(slotRef).catch((err) => console.warn('[scu] 打开全屏失败:', err));
            }, 230);
            return;
        }
        if (action === 'img-zone-low') {
            // 下方 70%~100% 热区：手机点它开关按钮（未显示→显示；已显示→收起）。
            // 桌面由 hover 控制，toggleActionsMenu 会直接 return，不写属性。
            if (ev.detail >= 2) {
                return;
            }
            const nowLow = Date.now();
            lastMidClick = nowLow;
            const slotLow = slot;
            window.setTimeout(() => {
                if (lastMidClick !== nowLow) {
                    return;
                }
                toggleActionsMenu(slotLow);
            }, 230);
            return;
        }
        if (action === 'img-fullscreen') {
            void openSlotFullscreen(slot).catch((err) => console.warn('[scu] 打开全屏失败:', err));
            return;
        }
        if (action === 'img-expand') {
            toggleCollapse(slot);
            return;
        }
        if (action === 'regen-slot') {
            void regenCurrentImage(slot);
            return;
        }
        if (action === 'fav-img') {
            const stamp = slot.dataset.scuStamp ? parseInt(slot.dataset.scuStamp, 10) : 0;
            if (stamp) {
                void toggleFavorite(stamp).then(() => updateFavBtn(slot));
            }
            return;
        }
        if (action === 'download-img') {
            const stamp = slot.dataset.scuStamp ? parseInt(slot.dataset.scuStamp, 10) : 0;
            if (stamp) {
                void downloadImage(stamp, 'webp').catch((err) => console.warn('[scu] 下载图片失败:', err));
            }
            return;
        }
        if (action === 'img-delete-menu') {
            void openImageDeleteMenu(slot);
            return;
        }
        if (action === 'remove-prompt') {
            // compact 卡片整体是 gen-slot 热区，这里拦一下别让它顺手触发生成
            ev.stopPropagation();
            void removePromptOnly(slot);
            return;
        }
        if (action === 'prev-version' || action === 'next-version') {
            void (async () => {
                const moved = await stepVersion(slotHash(slot), action === 'prev-version' ? -1 : 1);
                if (moved) {
                    await showGroupInSlot(slot);
                }
            })();
        }
    });
}

/** 启动正文渲染：初次渲染 + 监听消息事件。 */
export function initChatRender(): void {
    bindDelegation();
    applyEmbedMaxHeight();
    void ensureFavoritesLoaded();
    // 队列订阅（全局只订阅一次）：用队列作为唯一状态源驱动正文卡片，与排队页面保持一致。
    subscribeQueue(refreshAllSlotsFromQueue);
    // 收藏状态变了（任意一处切换）：同步所有正文槽位上的收藏按钮
    document.addEventListener(FAVORITES_CHANGED_EVENT, () => {
        document.querySelectorAll<HTMLElement>('.scu-img-slot').forEach((s) => {
            updateFavBtn(s);
        });
    });
    const types = eventTypes();
    const refresh = (): void => {
        window.setTimeout(() => {
            renderAllMessages();
            markSlotPlaceholders();
        }, 60);
    };
    if (types) {
        for (const key of ['CHARACTER_MESSAGE_RENDERED', 'USER_MESSAGE_RENDERED', 'MESSAGE_SWIPED', 'MESSAGE_EDITED', 'CHAT_CHANGED', 'MORE_MESSAGES_LOADED']) {
            const name = types[key];
            if (name) {
                onEvent(name, refresh);
            }
        }
    }
    // 首次渲染：消息 DOM 可能在插件初始化时还没就绪，多试几个时间点。
    for (const delay of [0, 120, 400, 1000, 2500, 5000]) {
        window.setTimeout(() => {
            renderAllMessages();
            markSlotPlaceholders();
        }, delay);
    }
    startObserver();
}

/** 观察消息区变化（滑动切换、编辑等场景下事件可能漏触发）。 */
let observer: MutationObserver | null = null;
function startObserver(): void {
    if (observer) {
        return;
    }
    try {
        const target = document.getElementById('chat') ?? document.body;
        let timer = 0;
        observer = new MutationObserver(() => {
            window.clearTimeout(timer);
            timer = window.setTimeout(() => {
                const hasRaw = [...document.querySelectorAll('.mes_text')].some((el) => (el.textContent ?? '').includes('image###'));
                if (hasRaw) {
                    renderAllMessages();
                }
                // 消息 DOM 被整体重建后（切聊天、向右滑步等）槽位会丢，这里补一次；
                // 渲染本身只读文档、不写槽位以外的节点，不会自激
                if (!document.querySelector('.mes_text .scu-img-slot') && hasRaw) {
                    renderAllMessages();
                }
                markSlotPlaceholders();
            }, 150);
        });
        observer.observe(target, { childList: true, subtree: true, characterData: true });
    } catch (err) {
        console.warn('[scu] 启动消息观察器失败:', err);
    }
}

/**
 * 给包着已渲染槽位的段落打标记样式。
 *
 * 正文标记被替换成块级槽位后，原本包着它的 <p> 会被浏览器拆出一个空壳 <p>，
 * 空壳里没有文字却占一行高度，看起来像多余的空行。
 * 只处理「去掉槽位后没有任何非空白文字」的容器，虚拟化裁剪等 <br> 不算内容。
 */
function collectTextNodesShallow(root: Node): Text[] {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
    const out: Text[] = [];
    let n: Node | null;
    while ((n = walker.nextNode()) !== null) {
        out.push(n as Text);
    }
    return out;
}

/** 段落里是否真的「看得见东西」：有非空白文字，或有图片 / 换行（虚拟化裁剪留下的 <br> 也要保留）。 */
function hasVisibleContent(root: HTMLElement): boolean {
    for (const t of collectTextNodesShallow(root)) {
        if ((t.nodeValue ?? '').trim()) {
            return true;
        }
    }
    return !!root.querySelector('img, br, video, canvas, svg');
}

let placeholderTouched = new Set<HTMLElement>();

function markSlotPlaceholders(): void {
    const next = new Set<HTMLElement>();
    document.querySelectorAll<HTMLElement>('.mes_text').forEach((mesText) => {
        mesText.querySelectorAll<HTMLElement>('.scu-img-slot').forEach((slot) => {
            const parent = slot.parentElement;
            if (!parent || parent === mesText || parent.tagName !== 'P') {
                return;
            }
            if (hasVisibleContent(parent)) {
                return;
            }
            parent.classList.add('scu-slot-wrapper');
            next.add(parent);
        });
    });
    placeholderTouched.forEach((el) => {
        if (!next.has(el)) {
            el.classList.remove('scu-slot-wrapper');
        }
    });
    placeholderTouched = next;
}

