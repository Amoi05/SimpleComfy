/**
 * 全屏看图：正文图片槽和图库共用。
 *
 * 交互约定：
 *   - 最左 / 最右 14% 热区（或键盘 ←/→）切上一张 / 下一张；只有一张时不动。
 *   - 正文与图库都首尾循环（最后一张点右回第一张）。
 *   - 键盘 ↑ / ↓切换底部遮罩里的提示词。
 *   - 点其余任意位置（含图片四周留白）退出。
 *
 * 只做「窗口内全屏」（黑底覆盖层）。不调 requestFullscreen：TT 的消息区在 iframe 里，
 * 原生全屏会被策略拒绝，反而多出一层「Esc 退出系统全屏但覆盖层还在」的体验。
 */

import { getSettings } from './config';
import { ensureFavoritesLoaded, isFavorite, loadImageBlob, loadMetaMd, parseMdMeta, stampHasPng, toggleFavorite, FAVORITES_CHANGED_EVENT } from './store';

export interface FsItem {
    stamp: number;
    /** 图片扩展名（png / webp）；下载时用来决定是否附带 md。正文来源可为空。 */
    ext?: string;
    /** 图片直链；没有就现场读 blob。 */
    url?: string;
    /** 读 blob 的兜底（url 为空时用）。 */
    load?: () => Promise<Blob>;
    /** 提示词：字符串直接显示，函数在需要显示时才调用（懒加载）。 */
    prompt?: string | (() => string | Promise<string>);
}

export interface FsOptions {
    items: FsItem[];
    index: number;
    /** 首尾循环：最后一张点右回第一张。 */
    loop?: boolean;
    /** 从哪儿放大过来的（正文槽位）；有值就做放大/缩回动画。 */
    fromRect?: { left: number; top: number; width: number; height: number };
    /** 关闭时把「最后停在的那张」回调出去（正文槽位用来同步当前版本）。 */
    onClose?: (stamp: number) => void;
    /** 删除当前图：由调用方实现实际删除与后续刷新。 */
    onDelete?: (stamp: number, ext: string) => Promise<void> | void;
}

type ViewerEl = HTMLElement & {
    scuCleanup?: () => void;
    /** 关的时候返回放大前的位置，外面据此做缩回动画。切过图后会被清空（不再缩回）。 */
    scuFrom?: { left: number; top: number; width: number; height: number };
    /** 当前显示的图片地址。 */
    scuUrl?: () => string;
    /** 当前图片在屏幕上的实际显示区域（含 object-fit contain 后的真实尺寸），缩回动画起点用。 */
    scuImgRect?: () => { left: number; top: number; width: number; height: number } | null;
};

let viewer: ViewerEl | null = null;

/** 跳图库钩子：由 gallery-ui 注入，避免 fullscreen-viewer ↔ gallery-ui 循环依赖。 */
let jumpGalleryHook: ((user: string, char: string) => void) | null = null;

/** 注入「筛选并切到图库」的回调（gallery-ui 模块加载时调用）。 */
export function setJumpGalleryHook(fn: (user: string, char: string) => void): void {
    jumpGalleryHook = fn;
}

/** 打开酒馆「背景」抽屉（设置面板嵌入其中）。已打开则不动。 */
function openBackgroundsDrawer(): void {
    const content = document.getElementById('Backgrounds');
    if (content && !content.classList.contains('closedDrawer')) {
        return;
    }
    (document.getElementById('backgrounds-drawer-toggle') as HTMLElement | null)?.click();
}

/** 把一个 blob 以指定文件名触发浏览器下载。 */
function saveBlobAs(blob: Blob, filename: string): void {
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    window.setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** 以文件名触发下载一个已有地址（objectURL / 直链）。同源 blob: 地址用 download 属性有效。 */
function saveUrlAs(url: string, filename: string): void {
    const a = document.createElement('a');
    a.href = url;
    a.download = filename;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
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
        console.warn('[scu] 复制失败:', err);
        return false;
    }
}

/**
 * 统一下载：正文图标条、大图查看器、图库共用。
 *
 * 规则：
 *   - 勾选 `downloadPng` 且目录下有 `<stamp>.png` → 下 png；否则下 webp。
 *   - 勾选 `downloadMetaMd` → 再附 `<stamp>.md`。
 *   - 只有直链（url）没有 load：按 ext 直接下该地址。
 */
export async function downloadImageWithMeta(item: FsItem, fallbackUrl?: string): Promise<void> {
    const ext = (item.ext ?? '').toLowerCase();
    const settings = getSettings();
    const withMd = settings.downloadMetaMd;
    if (item.load) {
        const useExt = settings.downloadPng && (await stampHasPng(item.stamp)) ? 'png' : ext || 'webp';
        const blob = await loadImageBlob(item.stamp, useExt);
        saveBlobAs(blob, `${item.stamp}.${useExt}`);
        if (withMd) {
            const md = await loadMetaMd(item.stamp);
            if (md) {
                saveBlobAs(new Blob([md], { type: 'text/markdown' }), `${item.stamp}.md`);
            }
        }
        return;
    }
    const url = fallbackUrl ?? item.url;
    if (!url) {
        return;
    }
    saveUrlAs(url, `${item.stamp}.${ext || 'png'}`);
}

const ICON_PREV = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m15 18-6-6 6-6"/></svg>';
const ICON_NEXT = '<svg viewBox="0 0 24 24" width="26" height="26" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m9 18 6-6-6-6"/></svg>';
const ICON_DOWNLOAD = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 12 5 5 5-5"/><path d="M5 21h14"/></svg>';
/** 提示词详情图标（列表样式，三行 + 逐行圆点）。 */
const ICON_INFO = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 6h13"/><path d="M8 12h13"/><path d="M8 18h13"/><path d="M3 6h.01"/><path d="M3 12h.01"/><path d="M3 18h.01"/></svg>';
/** 复制图标（两张叠起的方片）。 */
const ICON_COPY = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>';
/** 删除图标（x 号）。 */
const ICON_DELETE = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
/** 放大图标（圆圈 + 加号）。 */
const ICON_ZOOM_IN = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M11 8v6M8 11h6"/></svg>';
/** 缩小图标（圆圈 + 减号）。 */
const ICON_ZOOM_OUT = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/><path d="M8 11h6"/></svg>';
/** 组合筛选图标（四叶草）。 */
const ICON_CLOVER = '<svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="8" cy="8" r="4"/><circle cx="16" cy="8" r="4"/><circle cx="8" cy="16" r="4"/><circle cx="16" cy="16" r="4"/></svg>';
/** 跳转图标（外链箭头）。 */
const ICON_JUMP = '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M14 4h6v6"/><path d="M20 4 11 13"/><path d="M18 14v4a2 2 0 0 1-2 2H6a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h4"/></svg>';
/** 收藏星标（空心 / 实心）。 */
const ICON_STAR = '<svg viewBox="0 0 24 24" width="20" height="20" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.3l6.1-.7z"/></svg>';
const ICON_STAR_FILLED = '<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.3l6.1-.7z"/></svg>';

/** 全屏删除确认框：确认返回 true（样式仿图库删除确认框）。 */
function confirmDeleteDialog(): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        const mask = document.createElement('div');
        mask.className = 'scu-dialog-mask scu-fs-confirm-mask';
        mask.innerHTML = `
            <div class="scu-dialog scu-dialog-sm">
                <div class="scu-dialog-title">删除这张图？</div>
                <div class="scu-dialog-text">图片、参数和正文里的记录会一起删除，无法恢复。</div>
                <div class="scu-row scu-row-end">
                    <button class="scu-btn" data-scu-fs-confirm="no">取消</button>
                    <button class="scu-btn scu-btn-danger" data-scu-fs-confirm="yes">删除</button>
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
            const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-scu-fs-confirm]');
            if (!btn) {
                if (ev.target === mask) {
                    finish(false);
                }
                return;
            }
            finish(btn.dataset.scuFsConfirm === 'yes');
        });
        // 吞掉按下事件，避免酒馆「点空白合上抽屉」被这一层点击触发
        mask.addEventListener('mousedown', (ev) => ev.stopPropagation(), true);
        document.body.appendChild(mask);
    });
}

/** 当前是否有全屏查看器开着。 */
export function isFullscreenViewerOpen(): boolean {
    return !!viewer && viewer.isConnected;
}

/** 关闭全屏查看器（含退出原生全屏、释放 objectURL）；从槽位放大来的会先缩回去。 */
export function closeFullscreenViewer(): void {
    if (!viewer) {
        return;
    }
    const el = viewer;
    viewer = null;
    try {
        el.scuCleanup?.();
    } catch {
        /* ignore */
    }
    el.remove();
    const from = el.scuFrom;
    const url = el.scuUrl?.();
    const startRect = el.scuImgRect?.() ?? null;
    if (from && url) {
        shrinkBack(url, startRect, from);
    }
}

/** 缩回动画：图片当前实际显示尺寸 → 回落位置。用真实 rect 当起点，避免大白框闪。 */
function shrinkBack(
    url: string,
    start: { left: number; top: number; width: number; height: number } | null,
    from: { left: number; top: number; width: number; height: number },
): void {
    // 起点优先用浮层图当前实际显示区域（竖图/横图尺寸不同）；拿不到就退化为居中最大可用区
    let startRect = start;
    if (!startRect) {
        const vw = window.innerWidth;
        const vh = window.innerHeight;
        const maxW = vw * 0.9;
        const maxH = vh * 0.88;
        startRect = { left: vw / 2 - maxW / 2, top: vh / 2 - maxH / 2, width: maxW, height: maxH };
    }
    const ghost = document.createElement('img');
    ghost.src = url;
    ghost.className = 'scu-fs-ghost';
    Object.assign(ghost.style, {
        left: `${startRect.left}px`,
        top: `${startRect.top}px`,
        width: `${startRect.width}px`,
        height: `${startRect.height}px`,
        objectFit: 'contain',
    });
    document.body.appendChild(ghost);
    void ghost.offsetWidth;
    Object.assign(ghost.style, {
        left: `${from.left}px`,
        top: `${from.top}px`,
        width: `${from.width}px`,
        height: `${from.height}px`,
    });
    window.setTimeout(() => ghost.remove(), 220);
}

/** 打开全屏查看器。 */
export function openFullscreenViewer(opts: FsOptions): void {
    closeFullscreenViewer();
    const items = opts.items.filter((it) => it.stamp > 0);
    if (!items.length) {
        return;
    }
    const loop = !!opts.loop;
    let idx = Math.min(Math.max(opts.index, 0), items.length - 1);
    /** 每张图各自的 objectURL，关闭时统一释放。 */
    const ownedUrls = new Map<number, string>();

    const root = document.createElement('div') as ViewerEl;
    root.className = 'scu-fs';
    root.tabIndex = -1;
    root.innerHTML = `
        <img class="scu-fs-img" alt="">
        <div class="scu-fs-zone scu-fs-zone-prev" title="上一张">${ICON_PREV}</div>
        <div class="scu-fs-zone scu-fs-zone-next" title="下一张">${ICON_NEXT}</div>
        <div class="scu-fs-counter"></div>
        <div class="scu-fs-toolbar">
            <button class="scu-fs-tool scu-fs-fav" title="收藏">${ICON_STAR}</button>
            <button class="scu-fs-tool scu-fs-download" title="下载图片">${ICON_DOWNLOAD}</button>
            <button class="scu-fs-tool scu-fs-zoom-out" title="缩小">${ICON_ZOOM_OUT}</button>
            <button class="scu-fs-tool scu-fs-zoom-in" title="放大">${ICON_ZOOM_IN}</button>
            <button class="scu-fs-tool scu-fs-prompt-toggle" title="提示词详情">${ICON_INFO}</button>
            <button class="scu-fs-tool scu-fs-delete" title="删除图片">${ICON_DELETE}</button>
        </div>
        <div class="scu-fs-prompt">
            <div class="scu-fs-meta"></div>
        </div>
    `;
    document.body.appendChild(root);
    viewer = root;

    const imgEl = root.querySelector('.scu-fs-img') as HTMLImageElement;
    const counterEl = root.querySelector('.scu-fs-counter') as HTMLElement;
    const promptEl = root.querySelector('.scu-fs-prompt') as HTMLElement;
    const promptTextEl = root.querySelector('.scu-fs-meta') as HTMLElement;
    root.dataset.scuFsMulti = items.length > 1 ? '1' : '0';

    /* ---------- 缩放 / 平移 ---------- */
    /** 最小 1（自适应 contain），最大 8 倍。 */
    const MIN_SCALE = 1;
    const MAX_SCALE = 8;
    let scale = 1;
    let tx = 0;
    let ty = 0;
    /** 正在拖拽平移（缩放 > 1 且按在图片上）。 */
    let dragging = false;
    let dragStartX = 0;
    let dragStartY = 0;
    let dragBaseTx = 0;
    let dragBaseTy = 0;
    /** 本次按下以来的位移，用来区分「点击」和「拖拽」。 */
    let movedDist = 0;

    const applyTransform = (animate = false): void => {
        imgEl.classList.toggle('scu-fs-img-anim', animate);
        imgEl.style.transform = `translate(${tx}px, ${ty}px) scale(${scale})`;
        imgEl.classList.toggle('scu-fs-img-zoomed', scale > 1);
        root.dataset.scuFsScale = scale.toFixed(2);
    };

    /** 把平移量夹回合法范围：缩放越大，可移动越远，但始终不外露过多。 */
    const clampPan = (): void => {
        // offsetWidth/Height 是不含 transform 的布局尺寸（object-fit contain 后的盒子），
        // 乘以 scale 得到当前视觉尺寸，避免依赖 getBoundingClientRect 的滞后值。
        const w = imgEl.offsetWidth * scale;
        const h = imgEl.offsetHeight * scale;
        const maxX = Math.max(0, (w - window.innerWidth) / 2);
        const maxY = Math.max(0, (h - window.innerHeight) / 2);
        tx = Math.min(maxX, Math.max(-maxX, tx));
        ty = Math.min(maxY, Math.max(-maxY, ty));
    };

    /** 重置缩放（切图 / 双击 / 缩回 1 倍时）。 */
    const resetZoom = (animate = false): void => {
        scale = 1;
        tx = 0;
        ty = 0;
        applyTransform(animate);
    };

    /** 以某个屏幕点为锚点设置缩放倍率（滚轮 / 双指用）。 */
    const zoomAt = (clientX: number, clientY: number, nextScale: number): void => {
        const clamped = Math.min(MAX_SCALE, Math.max(MIN_SCALE, nextScale));
        if (Math.abs(clamped - scale) < 1e-4) {
            return;
        }
        // 图片容器 .scu-fs 铺满视口且 flex 居中，所以图片的「布局中心」固定是视口中心，
        // 不随 transform 变化。用它做锚点，别用 getBoundingClientRect（含 transform，
        // 会触发 reflow 且把 translate 多算一次，双指缩放时锚点漂移、图片闪动）。
        const cx = window.innerWidth / 2;
        const cy = window.innerHeight / 2;
        const ratio = clamped / scale;
        tx = clientX - cx - (clientX - cx - tx) * ratio;
        ty = clientY - cy - (clientY - cy - ty) * ratio;
        scale = clamped;
        if (scale <= MIN_SCALE + 1e-4) {
            scale = MIN_SCALE;
            tx = 0;
            ty = 0;
        }
        clampPan();
        applyTransform(false);
    };

    /* ---------- 收藏 ---------- */
    const favEl = root.querySelector('.scu-fs-fav') as HTMLButtonElement;
    /** 同步收藏按钮图标到当前图（items[idx]）。 */
    const syncFavBtn = (): void => {
        if (!favEl) {
            return;
        }
        const it = items[idx];
        const fav = !!it && isFavorite(it.stamp);
        favEl.classList.toggle('scu-fav-on', fav);
        favEl.title = fav ? '取消收藏' : '收藏';
        favEl.innerHTML = fav ? ICON_STAR_FILLED : ICON_STAR;
    };
    favEl?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const it = items[idx];
        if (!it) {
            return;
        }
        void toggleFavorite(it.stamp).then(syncFavBtn);
    });
    /** 别处切换收藏时，同步本大图里的星标。 */
    const onFavChanged = (): void => syncFavBtn();
    document.addEventListener(FAVORITES_CHANGED_EVENT, onFavChanged);

    /* ---------- 下载 ---------- */
    const downloadEl = root.querySelector('.scu-fs-download') as HTMLButtonElement;
    const doDownload = async (): Promise<void> => {
        const it = items[idx];
        if (!it) {
            return;
        }
        try {
            await downloadImageWithMeta(it, imgEl.src);
        } catch (err) {
            console.warn('[scu] 下载图片失败:', err);
        }
    };
    downloadEl?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void doDownload();
    });

    /* ---------- 放大 / 缩小按钮（视口中心为锚点） ---------- */
    const zoomInEl = root.querySelector('.scu-fs-zoom-in') as HTMLButtonElement;
    const zoomOutEl = root.querySelector('.scu-fs-zoom-out') as HTMLButtonElement;
    zoomInEl?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        zoomAt(window.innerWidth / 2, window.innerHeight / 2, scale * 1.2);
    });
    zoomOutEl?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        zoomAt(window.innerWidth / 2, window.innerHeight / 2, scale / 1.2);
    });

    /* ---------- 删除 ---------- */
    const deleteEl = root.querySelector('.scu-fs-delete') as HTMLButtonElement;
    const doDelete = async (): Promise<void> => {
        const it = items[idx];
        if (!it) {
            return;
        }
        if (isFavorite(it.stamp)) {
            window.toastr?.warning?.('这张图已收藏，取消收藏后才能删除');
            return;
        }
        if (!opts.onDelete) {
            return;
        }
        const ok = await confirmDeleteDialog();
        if (!ok || viewer !== root) {
            return;
        }
        try {
            await opts.onDelete(it.stamp, it.ext ?? '');
        } catch (err) {
            console.warn('[scu] 全屏删除图片失败:', it.stamp, err);
            return;
        }
        if (viewer !== root) {
            return;
        }
        // 从列表里移除当前项，释放它的 objectURL
        const [removed] = items.splice(idx, 1);
        if (removed) {
            const owned = ownedUrls.get(removed.stamp);
            if (owned) {
                URL.revokeObjectURL(owned);
                ownedUrls.delete(removed.stamp);
            }
        }
        // 删过图就不再「缩回打开时那张图的位置」——原图已不存在，硬缩会闪白框
        root.scuFrom = undefined;
        if (!items.length) {
            closeFullscreenViewer();
            return;
        }
        // 停在原位置（若删的是最后一张则回退到末尾）
        const next = Math.min(idx, items.length - 1);
        void render(next);
    };
    deleteEl?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        void doDelete();
    });


    const promptOpen = (): boolean => promptEl.classList.contains('scu-fs-prompt-open');

    /** 生成时间格式化：yy-mm-dd hh:mm（本地时区）。 */
    const formatStamp = (stamp: number): string => {
        const d = new Date(stamp);
        const pad = (n: number) => String(n).padStart(2, '0');
        return `${pad(d.getFullYear() % 100)}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
    };

    /** 转义 HTML（md 内容来自工作流/用户，避免注入）。 */
    const escHtml = (s: string): string =>
        s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

    /** 把 lora 摘要拆成「名字 + 值」条目（原始格式：`名字(值1, 值2); ...`）。 */
    const splitLoras = (lora: string): { name: string; vals: string; raw: string }[] => {
        return lora
            .split(';')
            .map((s) => s.trim())
            .filter(Boolean)
            .map((entry) => {
                const m = /^(.*?)\(([^)]*)\)$/.exec(entry);
                if (!m) {
                    return { name: entry, vals: '', raw: entry };
                }
                const name = m[1].trim();
                const vals = m[2]
                    .split(',')
                    .map((s) => s.trim())
                    .filter(Boolean)
                    .join(', ');
                return { name, vals, raw: `${name} (${vals})` };
            });
    };

    /** 当前图的 md 解析结果（点 user/char 跳图库时取用）。 */
    let currentMeta: ReturnType<typeof parseMdMeta> | null = null;

    /** 结构化渲染提示词详情（标签点击复制/跳图库）。 */
    const renderMeta = (meta: ReturnType<typeof parseMdMeta>, fallbackPrompt: string): void => {
        currentMeta = meta;
        const it = items[idx];
        const stamp = it?.stamp ?? 0;
        // ---- 头部行：user名[跳转] char名[跳转] [四叶草] + 生成时间（靠右），不分栏 ----
        const headParts: string[] = [];
        if (meta.user) {
            headParts.push(
                `<button class="scu-fs-jump-text" data-scu-fs-jump="user" title="图库筛选该用户">` +
                    `<span>${escHtml(meta.user)}</span>${ICON_JUMP}</button>`,
            );
        }
        if (meta.char) {
            headParts.push(
                `<button class="scu-fs-jump-text" data-scu-fs-jump="char" title="图库筛选该角色">` +
                    `<span>${escHtml(meta.char)}</span>${ICON_JUMP}</button>`,
            );
        }
        if (meta.user || meta.char) {
            headParts.push(`<button class="scu-fs-clover-btn" data-scu-fs-jump="combo" title="user×char 组合筛选">${ICON_CLOVER}</button>`);
        }
        let html =
            `<div class="scu-fs-meta-row scu-fs-meta-head">` +
                `<span class="scu-fs-meta-headtags">${headParts.join('')}</span>` +
                (stamp ? `<span class="scu-fs-meta-time">${formatStamp(stamp)}</span>` : '') +
            `</div>` +
            `<div class="scu-fs-meta-sep"></div>`;

        // ---- 主体：左栏（模型/采样器/seed + LoRA + 正面模板 + 负面） / 右栏（正面提示词） ----
        const leftParts: string[] = [];
        const rightParts: string[] = [];

        // 参数标签行：外层胶囊（老样式），内层「model」白底小标牌；点复制值
        const paramTags: string[] = [];
        const addParam = (label: string, val: string): void => {
            paramTags.push(
                `<button class="scu-fs-tag" data-scu-fs-copy="${escHtml(val)}" title="点击复制">` +
                    `<span class="scu-fs-tag-key">${escHtml(label)}</span>` +
                    `<span class="scu-fs-tag-val">${escHtml(val)}</span></button>`,
            );
        };
        if (meta.model) {
            addParam('model', meta.model);
        }
        if (meta.sampler) {
            addParam('sampler', meta.sampler);
        }
        if (meta.seed !== undefined && meta.seed !== '') {
            addParam('seed', String(meta.seed));
        }
        if (paramTags.length) {
            leftParts.push(`<div class="scu-fs-meta-row">${paramTags.join('')}</div>`);
        }

        // LoRA 单独一段：标题 + 复制整段（每行 `名字(值1, 值2);`），标签 `名字(值1, 值2)` 另起一行
        if (meta.lora) {
            const loras = splitLoras(meta.lora);
            const loraAllText = loras.map((l) => `${l.raw};`).join('\n');
            const loraTags = loras
                .map((l) => `<button class="scu-fs-tag" data-scu-fs-copy="${escHtml(l.raw)}" title="点击复制">${escHtml(l.raw)}</button>`)
                .join('');
            leftParts.push(
                `<div class="scu-fs-meta-block scu-fs-meta-lora">` +
                    `<div class="scu-fs-meta-block-head">` +
                        `<span class="scu-fs-meta-label-bold">LoRA</span>` +
                        `<button class="scu-fs-copy-icon" data-scu-fs-copy="${escHtml(loraAllText)}" title="复制全部 LoRA">${ICON_COPY}</button>` +
                    `</div>` +
                    `<div class="scu-fs-meta-row">${loraTags}</div>` +
                `</div>`,
            );
        }

        // 正/负提示词块：文字加粗 + 复制图标按钮
        const textBlock = (label: string, value: string): string =>
            `<div class="scu-fs-meta-block">` +
                `<div class="scu-fs-meta-block-head">` +
                    `<span class="scu-fs-meta-label-bold">${label}</span>` +
                    `<button class="scu-fs-copy-icon" data-scu-fs-copy="${escHtml(value)}" title="复制">${ICON_COPY}</button>` +
                `</div>` +
                `<div class="scu-fs-meta-block-body">${escHtml(value)}</div>` +
            `</div>`;

        if (meta.positive) {
            leftParts.push(textBlock('正面提示词模板', meta.positive));
        }
        if (meta.negative) {
            leftParts.push(textBlock('负面提示词', meta.negative));
        }
        const mainPrompt = meta.prompt || fallbackPrompt;
        if (mainPrompt) {
            rightParts.push(textBlock('正面提示词', mainPrompt));
        }

        // 内容全空 → 空提示；但 head 里有 user/char 跳转按钮时仍要显示 head
        if (!leftParts.length && !rightParts.length) {
            const emptyHtml = '<div class="scu-fs-meta-empty">⚠️这张图没有记录提示词</div>';
            promptTextEl.innerHTML = headParts.length ? html + emptyHtml : emptyHtml;
            return;
        }
        html +=
            `<div class="scu-fs-meta-cols">` +
                `<div class="scu-fs-meta-col scu-fs-meta-col-left">${leftParts.join('')}</div>` +
                `<div class="scu-fs-meta-col scu-fs-meta-col-right">${rightParts.join('')}</div>` +
            `</div>`;
        promptTextEl.innerHTML = html;
    };

    const loadPrompt = (): void => {
        const it = items[idx];
        if (!it) {
            return;
        }
        const stamp = it.stamp;
        promptTextEl.textContent = '读取中…';
        void (async () => {
            let meta: ReturnType<typeof parseMdMeta> | null = null;
            let fallbackPrompt = '';
            try {
                const md = await loadMetaMd(stamp);
                if (md) {
                    meta = parseMdMeta(md);
                }
                // md 缺失时退回外部传入的 prompt（正文词 / 图库词）
                if (!meta && it.prompt) {
                    fallbackPrompt = typeof it.prompt === 'string' ? it.prompt : await it.prompt();
                }
            } catch (err) {
                console.warn('[scu] 读取提示词失败:', err);
            }
            if (viewer !== root) {
                return;
            }
            if (meta) {
                renderMeta(meta, fallbackPrompt);
            } else {
                promptTextEl.textContent = fallbackPrompt || '（这张图没有记录提示词）';
            }
        })();
    };

    const showPrompt = (): void => {
        promptEl.classList.add('scu-fs-prompt-open');
        loadPrompt();
    };

    const togglePrompt = (): void => {
        if (promptOpen()) {
            promptEl.classList.remove('scu-fs-prompt-open');
        } else {
            showPrompt();
        }
    };

    // 底部「提示词详情」图标：开/关提示词遮罩；点按钮不触发外层「点空白关闭」
    const promptToggleEl = root.querySelector('.scu-fs-prompt-toggle') as HTMLButtonElement;
    promptToggleEl?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        togglePrompt();
    });

    // 提示词详情内的点击委托：标签复制 / user·char 跳图库
    promptEl.addEventListener('click', (ev) => {
        const t = ev.target as HTMLElement;
        const copyBtn = t.closest<HTMLElement>('[data-scu-fs-copy]');
        if (copyBtn) {
            ev.stopPropagation();
            const val = copyBtn.dataset.scuFsCopy ?? '';
            void copyText(val).then((ok) => {
                if (!ok) {
                    return;
                }
                window.toastr?.success?.('已复制到剪贴板');
            });
            return;
        }
        const jumpBtn = t.closest<HTMLElement>('[data-scu-fs-jump]');
        if (jumpBtn) {
            ev.stopPropagation();
            const kind = jumpBtn.dataset.scuFsJump;
            const u = currentMeta?.user ?? '';
            const c = currentMeta?.char ?? '';
            let fu = '';
            let fc = '';
            if (kind === 'user') {
                fu = u;
            } else if (kind === 'char') {
                fc = c;
            } else {
                fu = u;
                fc = c;
            }
            closeFullscreenViewer();
            openBackgroundsDrawer();
            jumpGalleryHook?.(fu, fc);
            return;
        }
        if (t.closest('.scu-fs-meta-block-body')) {
            // 点正文选中文本，不收起
            return;
        }
        if (t.closest('.scu-fs-meta')) {
            // 点详情空白：不收起
            ev.stopPropagation();
            return;
        }
    });

    /** 渲染指定下标；图片缺失就顺延到下一张（全缺就关掉）。 */
    const render = async (target: number): Promise<void> => {
        const it = items[target];
        if (!it) {
            return;
        }
        await ensureFavoritesLoaded();
        // 切到别的图后就不再「缩回打开时那张图的位置」——位置对不上，硬缩会闪白框
        if (target !== opts.index) {
            root.scuFrom = undefined;
        }
        idx = target;
        promptEl.classList.remove('scu-fs-prompt-open');
        counterEl.textContent = items.length > 1 ? `${idx + 1} / ${items.length}` : '';
        root.dataset.scuFsReady = '0';

        let url = it.url ?? ownedUrls.get(it.stamp) ?? '';
        if (!url && it.load) {
            try {
                const blob = await it.load();
                url = URL.createObjectURL(blob);
                ownedUrls.set(it.stamp, url);
            } catch (err) {
                console.warn('[scu] 全屏读图失败:', it.stamp, err);
            }
        }
        if (viewer !== root) {
            return;
        }
        if (!url) {
            if (idx + 1 < items.length) {
                await render(idx + 1);
            } else {
                closeFullscreenViewer();
            }
            return;
        }
        imgEl.src = url;
        root.dataset.scuFsReady = '1';
        // 换图重置缩放与平移
        resetZoom(false);
        syncFavBtn();
    };

    const step = (dir: 1 | -1): void => {
        if (items.length < 2) {
            return;
        }
        let next = idx + dir;
        if (next < 0) {
            next = loop ? items.length - 1 : 0;
        } else if (next >= items.length) {
            next = loop ? 0 : items.length - 1;
        }
        if (next !== idx) {
            void render(next);
        }
    };

    root.scuCleanup = () => {
        document.removeEventListener(FAVORITES_CHANGED_EVENT, onFavChanged);
        ownedUrls.forEach((u) => URL.revokeObjectURL(u));
        ownedUrls.clear();
        const last = items[idx];
        if (opts.onClose && last) {
            try {
                opts.onClose(last.stamp);
            } catch (err) {
                console.warn('[scu] 大图关闭回调失败:', err);
            }
        }
    };

    // 吞掉浮层内的按下事件：酒馆「点空白处合上抽屉」的逻辑。
    // 桌面端挂在 mousedown 上，浮层里没有 mousedown 业务监听，capture 阶段拦即可。
    // 移动端走 touchstart/pointerdown，这两个在浮层里有拖拽/双指缩放监听（冒泡阶段），
    // 不能放 capture 阶段拦（会中断传播、误伤业务），改到下面冒泡阶段拦（见 bubbleSwallow）。
    const swallowDown = (ev: Event): void => ev.stopPropagation();
    root.addEventListener('mousedown', swallowDown, true);

    // 滚轮缩放：以鼠标点为锚点。需要非 passive 才能 preventDefault。
    // 鼠标在提示词遮罩上时滚轮交给原生滚动，不缩放。
    root.addEventListener(
        'wheel',
        (ev) => {
            const t = ev.target as HTMLElement;
            if (t.closest('.scu-fs-prompt')) {
                return;
            }
            ev.preventDefault();
            const factor = ev.deltaY < 0 ? 1.12 : 1 / 1.12;
            zoomAt(ev.clientX, ev.clientY, scale * factor);
        },
        { passive: false },
    );

    // 拖拽平移（缩放 > 1 时）与「点击/拖拽」区分：按下记起点，移动超过阈值即视为拖拽。
    root.addEventListener('pointerdown', (ev) => {
        if (ev.button !== 0) {
            return;
        }
        const onImg = ev.target === imgEl;
        if (!onImg) {
            return;
        }
        dragging = true;
        movedDist = 0;
        dragStartX = ev.clientX;
        dragStartY = ev.clientY;
        dragBaseTx = tx;
        dragBaseTy = ty;
        if (scale > 1) {
            imgEl.classList.add('scu-fs-img-grabbing');
        }
    });
    root.addEventListener('pointermove', (ev) => {
        if (!dragging) {
            return;
        }
        const dx = ev.clientX - dragStartX;
        const dy = ev.clientY - dragStartY;
        movedDist = Math.max(movedDist, Math.hypot(dx, dy));
        if (scale > 1) {
            tx = dragBaseTx + dx;
            ty = dragBaseTy + dy;
            clampPan();
            applyTransform(false);
            if (movedDist > 4) {
                ev.preventDefault();
            }
        }
    });
    const endDrag = (): void => {
        dragging = false;
        imgEl.classList.remove('scu-fs-img-grabbing');
    };
    root.addEventListener('pointerup', endDrag);
    root.addEventListener('pointercancel', endDrag);
    root.addEventListener('pointerleave', endDrag);

    // 双指缩放（触摸屏）：记录两指起始距离，按比例缩放；单指在缩放 > 1 时平移。
    let pinchStartDist = 0;
    let pinchStartScale = 1;
    let pinchStartTx = 0;
    let pinchStartTy = 0;
    let pinchMidX = 0;
    let pinchMidY = 0;
    // 单指水平滑动切图（仅 scale ≤ 1 时）：记起点与位移
    let swipeStartX = 0;
    let swipeStartY = 0;
    let swipeDX = 0;
    let swipeDY = 0;
    let swipeActive = false;
    root.addEventListener(
        'touchstart',
        (ev) => {
            // 详情面板内的触摸归面板自己（滚动/选字/点按），不进入大图手势判定
            if ((ev.target as HTMLElement).closest?.('.scu-fs-prompt')) {
                swipeActive = false;
                pinchStartDist = 0;
                return;
            }
            if (ev.touches.length === 2) {
                const a = ev.touches[0];
                const b = ev.touches[1];
                pinchStartDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
                pinchStartScale = scale;
                pinchStartTx = tx;
                pinchStartTy = ty;
                pinchMidX = (a.clientX + b.clientX) / 2;
                pinchMidY = (a.clientY + b.clientY) / 2;
                swipeActive = false;
            } else if (ev.touches.length === 1 && scale <= 1.01) {
                const t = ev.touches[0];
                swipeStartX = t.clientX;
                swipeStartY = t.clientY;
                swipeDX = 0;
                swipeDY = 0;
                swipeActive = true;
            }
        },
        { passive: true },
    );
    root.addEventListener(
        'touchmove',
        (ev) => {
            if (ev.touches.length === 2 && pinchStartDist > 0) {
                ev.preventDefault();
                const a = ev.touches[0];
                const b = ev.touches[1];
                const dist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
                // 目标倍率相对起始倍率的比例
                const s = Math.min(MAX_SCALE, Math.max(MIN_SCALE, pinchStartScale * (dist / pinchStartDist)));
                const ratio = s / pinchStartScale;
                // 锚点固定为「起始两指中点」，基于起始 scale/translate 做绝对计算，
                // 手指中点在缩放过程中漂移也不会把图片带跑（不闪、不乱跳）。
                const cx = window.innerWidth / 2;
                const cy = window.innerHeight / 2;
                tx = pinchMidX - cx - (pinchMidX - cx - pinchStartTx) * ratio;
                ty = pinchMidY - cy - (pinchMidY - cy - pinchStartTy) * ratio;
                scale = s;
                if (scale <= MIN_SCALE + 1e-4) {
                    scale = MIN_SCALE;
                    tx = 0;
                    ty = 0;
                }
                clampPan();
                applyTransform(false);
            } else if (swipeActive && ev.touches.length === 1) {
                const t = ev.touches[0];
                swipeDX = t.clientX - swipeStartX;
                swipeDY = t.clientY - swipeStartY;
            }
        },
        { passive: false },
    );
    root.addEventListener('touchend', () => {
        pinchStartDist = 0;
        if (swipeActive) {
            swipeActive = false;
            // 水平位移明显大于垂直位移，且超过阈值 → 切图（左滑下一张 / 右滑上一张）
            const TH = 50;
            if (Math.abs(swipeDX) > TH && Math.abs(swipeDX) > Math.abs(swipeDY) * 1.2) {
                // 防止松手时的 click 被当成点图片退出：把 movedDist 抬高
                movedDist = Math.max(movedDist, Math.abs(swipeDX));
                if (swipeDX < 0) {
                    step(1);
                } else {
                    step(-1);
                }
            } else if (swipeDY < -TH && Math.abs(swipeDY) > Math.abs(swipeDX) * 1.2) {
                // 上划 → 显示/隐藏提示词详情；同样抬高 movedDist 防止松手 click 误关
                movedDist = Math.max(movedDist, Math.abs(swipeDY));
                togglePrompt();
            }
        }
    });

    // 移动端「点空白处合抽屉」也会挂在 touchstart/pointerdown 上，得拦住不让它冒泡到 document。
    // 放冒泡阶段（不用 capture）：这样和上面同阶段的拖拽/双指监听不冲突——stopPropagation
    // 不阻断同一阶段内其它监听器，拖拽、双指缩放照常触发，只拦掉继续往 document 冒泡这一段。
    const bubbleSwallow = (ev: Event): void => ev.stopPropagation();
    root.addEventListener('pointerdown', bubbleSwallow);
    root.addEventListener('touchstart', bubbleSwallow, { passive: true });

    // 双击图片：1 倍时放大到 2.5，已放大则缩回 1 倍。
    root.addEventListener('dblclick', (ev) => {
        if (ev.target !== imgEl) {
            return;
        }
        if (scale > 1.01) {
            resetZoom(true);
        } else {
            zoomAt(ev.clientX, ev.clientY, 2.5);
        }
    });

    // 点图片关闭大图；底部工具栏按钮各管各的；点其他任意留白也关闭
    root.addEventListener('click', (ev) => {
        const target = ev.target as HTMLElement;
        if (target.closest('.scu-fs-prompt')) {
            if (target.closest('.scu-fs-meta')) {
                // 详情内部（标签复制 / 跳图库 / 选文本）已在自身委托里处理，不收起
                return;
            }
            if (promptOpen()) {
                promptEl.classList.remove('scu-fs-prompt-open');
            }
            return;
        }
        // 底部工具栏（下载 / 详情）按钮自行处理，不让这里误关大图
        if (target.closest('.scu-fs-toolbar')) {
            return;
        }
        if (target.closest('.scu-fs-zone-prev')) {
            step(-1);
            return;
        }
        if (target.closest('.scu-fs-zone-next')) {
            step(1);
            return;
        }
        // 提示词开着时，点图片或四周留白先收起提示词，不关大图
        if (promptOpen()) {
            if (movedDist > 4) {
                movedDist = 0;
                return;
            }
            promptEl.classList.remove('scu-fs-prompt-open');
            return;
        }
        if (target === imgEl) {
            // 刚拖拽过就不算点击，避免平移松手时误关大图
            if (movedDist > 4) {
                movedDist = 0;
                return;
            }
            // 放大后单击图片无反应（双击才缩回 1 倍）；1 倍时单击图片退出
            if (scale > 1.01) {
                return;
            }
            closeFullscreenViewer();
            return;
        }
        // 其他任意位置（含图片四周留白）：退出
        // 拖拽（缩放后平移）松手时落点可能在留白处，别误退出
        if (movedDist > 4) {
            movedDist = 0;
            return;
        }
        closeFullscreenViewer();
    });

    const onKey = (ev: KeyboardEvent): void => {
        if (viewer !== root) {
            return;
        }
        if (ev.key === 'Escape') {
            ev.preventDefault();
            closeFullscreenViewer();
            return;
        }
        if (ev.key === 'ArrowLeft' || ev.key === 'ArrowRight') {
            ev.preventDefault();
            ev.stopPropagation();
            step(ev.key === 'ArrowLeft' ? -1 : 1);
            return;
        }
        if (ev.key === 'ArrowUp' || ev.key === 'ArrowDown') {
            ev.preventDefault();
            ev.stopPropagation();
            togglePrompt();
            return;
        }
        if (ev.key === ' ' || ev.key === 'Spacebar') {
            ev.preventDefault();
            ev.stopPropagation();
            togglePrompt();
        }
    };
    root.addEventListener('keydown', onKey);

    window.setTimeout(() => {
        if (viewer === root) {
            root.focus({ preventScroll: true });
        }
    }, 0);

    void render(idx);
    if (opts.fromRect) {
        root.scuFrom = opts.fromRect;
        root.scuUrl = () => imgEl.src;
        // 缩回动画起点用浮层图当前真实显示区域（object-fit contain 后的实际尺寸），
        // 避免竖图/窄图缩回时从「最大可用区大白框」开始 → 白框闪。
        root.scuImgRect = () => {
            const r = imgEl.getBoundingClientRect();
            if (!r.width || !r.height) {
                return null;
            }
            return { left: r.left, top: r.top, width: r.width, height: r.height };
        };
        root.classList.add('scu-fs-zoom');
    }
}
