/**
 * Lora 候选缩略图的「看大图」浮层。
 *
 * 只做一件事：把缩略图放大看清楚。不带提示词、不带左右切换、不做放大动画。
 * 关闭方式：点浮层任意位置（含四周空白）、或按 Esc。不画叉号（点哪里都关，画了反而误导）。
 * 若 lora 带 civitai 地址，图片下方居中显示「在 civitai 查看」按钮。
 *
 * 必须同时吞掉 mousedown / pointerdown：
 * 酒馆「点空白处合上抽屉」的逻辑挂在 mousedown 上，它比 click 更早发生。
 * 只在 click 上拦是不够的——抽屉会在 mousedown 那一下就关掉。
 *
 * 为什么不复用 fullscreen-viewer：那个是给本地图片（stamp + blob + 提示词遮罩 +
 * 左右切图热区）设计的，这里只有远程 URL 和一个「点一下就走」的诉求。
 */

import { toCivitaiRed } from './comfy-api';

/** 封面图（civitai 示例图）自带的生成参数。 */
export interface LoraImageParams {
    seed?: string | number | null;
    steps?: number | string;
    cfg?: number | string;
    sampler?: string;
    model?: string;
    positive?: string;
    negative?: string;
    width?: number;
    height?: number;
}

/** 当前打开着的浮层（同时只允许一个）。 */
let overlay: HTMLElement | null = null;

/** 浮层用到的 blob objectURL，关闭时释放。 */
let ownedUrl: string | null = null;

const ICON_COPY =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
const ICON_JUMP =
    '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>';

function escHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

function hasParams(p?: LoraImageParams): boolean {
    return !!p && Object.values(p).some((v) => v !== undefined && v !== null && v !== '');
}

/**
 * 详情面板 HTML（风格对齐图库大图，单栏）：
 * 第一行 lora 名 + 在 civitai.red 查看；下面依次是参数标签、negative、positive。
 */
function metaHtml(loraName: string, civitaiUrl: string | undefined, p?: LoraImageParams): string {
    const headParts: string[] = [];
    if (loraName) {
        headParts.push(`<span class="scu-fs-meta-label-bold scu-thumb-fs-name" title="${escHtml(loraName)}">${escHtml(loraName)}</span>`);
    }
    if (civitaiUrl) {
        headParts.push(
            `<button class="scu-fs-jump-text" data-scu-action="open-civitai" title="在 civitai.red 查看">` +
                `<span>在 civitai.red 查看</span>${ICON_JUMP}</button>`,
        );
    }
    let html =
        `<div class="scu-fs-meta-row scu-fs-meta-head"><span class="scu-fs-meta-headtags">${headParts.join('')}</span></div>`;
    if (!hasParams(p)) {
        return html;
    }

    const paramTags: string[] = [];
    const addParam = (label: string, val: unknown): void => {
        if (val === undefined || val === null || val === '') {
            return;
        }
        const text = String(val);
        paramTags.push(
            `<button class="scu-fs-tag" data-scu-copy="${escHtml(text)}" title="点击复制">` +
                `<span class="scu-fs-tag-key">${escHtml(label)}</span>` +
                `<span class="scu-fs-tag-val">${escHtml(text)}</span></button>`,
        );
    };
    addParam('seed', p?.seed);
    addParam('steps', p?.steps);
    addParam('cfg', p?.cfg);
    addParam('sampler', p?.sampler);
    addParam('model', p?.model);
    if (p?.width && p?.height) {
        addParam('尺寸', `${p.width}×${p.height}`);
    }

    const textBlock = (label: string, value: string): string =>
        `<div class="scu-fs-meta-block">` +
            `<div class="scu-fs-meta-block-head">` +
                `<span class="scu-fs-meta-label-bold">${label}</span>` +
                `<button class="scu-fs-copy-icon" data-scu-copy="${escHtml(value)}" title="复制">${ICON_COPY}</button>` +
            `</div>` +
            `<div class="scu-fs-meta-block-body">${escHtml(value)}</div>` +
        `</div>`;

    const parts: string[] = [];
    if (paramTags.length) {
        parts.push(`<div class="scu-fs-meta-row">${paramTags.join('')}</div>`);
    }
    if (p?.negative) {
        parts.push(textBlock('negative', p.negative));
    }
    if (p?.positive) {
        parts.push(textBlock('positive', p.positive));
    }
    html += `<div class="scu-fs-meta-sep"></div>`;
    html += parts.join('');
    return html;
}

/** 关闭浮层。没有打开时什么也不做。 */
export function closeLoraThumbViewer(): void {
    overlay?.remove();
    overlay = null;
    if (ownedUrl) {
        URL.revokeObjectURL(ownedUrl);
        ownedUrl = null;
    }
}

/** 复制文本到剪贴板；失败返回 false。 */
async function copyText(text: string): Promise<boolean> {
    if (!text) {
        return false;
    }
    try {
        if (navigator.clipboard?.writeText) {
            await navigator.clipboard.writeText(text);
            return true;
        }
    } catch {
        // 走下面的兜底
    }
    try {
        const ta = document.createElement('textarea');
        ta.value = text;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        const ok = document.execCommand('copy');
        ta.remove();
        return ok;
    } catch (err) {
        console.warn('[scu] 复制 civitai 链接失败:', err);
        return false;
    }
}

/**
 * 打开 civitai：桌面端 window.open 会用系统浏览器打开 http/https 外链；
 * 返回 null 或被拦（移动端/弹窗阻止）则退回复制到剪贴板。
 */
async function openCivitai(url: string): Promise<void> {
    const target = toCivitaiRed(url);
    let opened: Window | null = null;
    try {
        opened = window.open(target, '_blank');
    } catch {
        opened = null;
    }
    if (!opened) {
        const ok = await copyText(target);
        if (ok) {
            window.toastr?.success?.(target, 'civitai 链接已复制');
        } else {
            window.toastr?.warning?.(target, '无法打开浏览器，请手动复制此链接');
        }
    }
}

/** 打开浮层显示指定图片地址，重复调用会先关掉上一个。civitaiUrl 有值时显示跳转按钮；params 有值时显示生成参数；loraName 显示在首行。 */
export function openLoraThumbViewer(
    url: string,
    civitaiUrl?: string,
    params?: LoraImageParams,
    loraName?: string,
): void {
    closeLoraThumbViewer();
    if (!url) {
        return;
    }

    const showParams = hasParams(params);
    const root = document.createElement('div');
    root.className = 'scu-thumb-fs' + (showParams ? ' scu-thumb-fs-has-params' : '');
    root.innerHTML = `
        <img class="scu-thumb-fs-img" alt="">
        <div class="scu-thumb-fs-panel scu-fs-meta">${metaHtml(loraName ?? '', civitaiUrl, params)}</div>
    `;
    const img = root.querySelector('.scu-thumb-fs-img') as HTMLImageElement;
    img.src = url;
    if (/^blob:/i.test(url)) {
        ownedUrl = url;
    }

    root.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const target = ev.target as HTMLElement;
        // 点 civitai 按钮：打开链接，不关闭浮层
        if (target.closest('[data-scu-action="open-civitai"]')) {
            void openCivitai(civitaiUrl as string);
            return;
        }
        // 点复制按钮/标签：复制内容，不关闭
        const copyBtn = target.closest<HTMLElement>('[data-scu-copy]');
        if (copyBtn) {
            const val = copyBtn.dataset.scuCopy ?? '';
            void copyText(val).then((ok) => {
                if (ok) {
                    window.toastr?.success?.('已复制到剪贴板');
                }
            });
            return;
        }
        // 点详情面板：不关闭（方便查看）
        if (target.closest('.scu-thumb-fs-panel')) {
            return;
        }
        // 其余任意位置（图片、四周空白）都关闭
        closeLoraThumbViewer();
    });

    // 浮层活着的时候，把按下的那几下全吞掉：不让它们到达下层「点空白处合抽屉」的判断
    // 移动端还要吞 touchstart / touchend（手机的关抽屉挂在触摸事件上）
    const swallow = (ev: Event): void => ev.stopPropagation();
    root.addEventListener('mousedown', swallow, true);
    root.addEventListener('pointerdown', swallow, true);
    root.addEventListener('touchstart', swallow, true);
    root.addEventListener('touchend', swallow, true);

    // 捕获阶段拦下 Esc：设置面板和其它浮层都监听 keydown，不能让它们也响应这一下
    const onKey = (ev: KeyboardEvent): void => {
        if (ev.key !== 'Escape') {
            return;
        }
        ev.preventDefault();
        ev.stopPropagation();
        closeLoraThumbViewer();
    };
    root.addEventListener('keydown', onKey);

    document.body.appendChild(root);
    overlay = root;
    root.focus({ preventScroll: true });
}
