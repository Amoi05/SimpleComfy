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
import { loadImageBlob, loadMetaMd, parseMdMeta, stampHasPng } from './store';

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
 *   - 目录下有 `<stamp>.png` → 下 png；否则下 webp。
 *   - 勾选 `downloadMetaMd` → 再附 `<stamp>.md`。
 *   - 只有直链（url）没有 load：按 ext 直接下该地址。
 */
export async function downloadImageWithMeta(item: FsItem, fallbackUrl?: string): Promise<void> {
    const ext = (item.ext ?? '').toLowerCase();
    const withMd = getSettings().downloadMetaMd;
    if (item.load) {
        const useExt = (await stampHasPng(item.stamp)) ? 'png' : ext || 'webp';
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
            <button class="scu-fs-tool scu-fs-download" title="下载图片">${ICON_DOWNLOAD}</button>
            <button class="scu-fs-tool scu-fs-prompt-toggle" title="提示词详情">${ICON_INFO}</button>
            <button class="scu-fs-tool scu-fs-delete" title="删除图片">${ICON_DELETE}</button>
        </div>
        <div class="scu-fs-prompt">
            <button class="scu-fs-prompt-copy" title="复制提示词">${ICON_COPY}<span>复制</span></button>
            <div class="scu-fs-prompt-text"></div>
        </div>
    `;
    document.body.appendChild(root);
    viewer = root;

    const imgEl = root.querySelector('.scu-fs-img') as HTMLImageElement;
    const counterEl = root.querySelector('.scu-fs-counter') as HTMLElement;
    const promptEl = root.querySelector('.scu-fs-prompt') as HTMLElement;
    const promptTextEl = root.querySelector('.scu-fs-prompt-text') as HTMLElement;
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

    /* ---------- 删除 ---------- */
    const deleteEl = root.querySelector('.scu-fs-delete') as HTMLButtonElement;
    const doDelete = async (): Promise<void> => {
        const it = items[idx];
        if (!it) {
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

    /** 把 md 参数拼成一段可读文本（模型/采样器/种子/lora/正负提示词/正文正面提示词）。 */
    const formatMetaText = (meta: ReturnType<typeof parseMdMeta>): string => {
        const rows: [string, string][] = [];
        if (meta.model) {
            rows.push(['模型', meta.model]);
        }
        if (meta.sampler) {
            rows.push(['采样器', meta.sampler]);
        }
        if (meta.seed !== undefined && meta.seed !== '') {
            rows.push(['种子', String(meta.seed)]);
        }
        if (meta.lora) {
            rows.push(['LoRA', meta.lora]);
        }
        if (meta.positive) {
            rows.push(['正面提示词模板', meta.positive]);
        }
        if (meta.prompt) {
            rows.push(['正文正面提示词', meta.prompt]);
        }
        if (meta.negative) {
            rows.push(['负面提示词', meta.negative]);
        }
        return rows.map(([k, v]) => `${k}：\n${v}`).join('\n\n');
    };

    const loadPrompt = (): void => {
        const it = items[idx];
        if (!it) {
            return;
        }
        const stamp = it.stamp;
        promptTextEl.textContent = '读取中…';
        void (async () => {
            let text = '';
            try {
                const md = await loadMetaMd(stamp);
                if (md) {
                    text = formatMetaText(parseMdMeta(md));
                }
                // md 缺失时退回外部传入的 prompt（正文词 / 图库词）
                if (!text && it.prompt) {
                    text = typeof it.prompt === 'string' ? it.prompt : await it.prompt();
                }
            } catch (err) {
                console.warn('[scu] 读取提示词失败:', err);
            }
            if (viewer !== root) {
                return;
            }
            promptTextEl.textContent = text || '（这张图没有记录提示词）';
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

    // 提示词遮罩右上角「复制」：复制当前显示的提示词全文，不收起遮罩
    const promptCopyEl = root.querySelector('.scu-fs-prompt-copy') as HTMLButtonElement;
    promptCopyEl?.addEventListener('click', (ev) => {
        ev.stopPropagation();
        const text = promptTextEl.textContent ?? '';
        void copyText(text).then((ok) => {
            if (!ok) {
                return;
            }
            // 给个短暂反馈：图标旁短暂显示「已复制」
            const label = promptCopyEl.querySelector('span');
            if (label) {
                const old = label.textContent;
                label.textContent = '已复制';
                promptCopyEl.classList.add('scu-fs-prompt-copied');
                window.setTimeout(() => {
                    label.textContent = old ?? '复制';
                    promptCopyEl.classList.remove('scu-fs-prompt-copied');
                }, 1200);
            }
        });
    });

    /** 渲染指定下标；图片缺失就顺延到下一张（全缺就关掉）。 */
    const render = async (target: number): Promise<void> => {
        const it = items[target];
        if (!it) {
            return;
        }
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
    root.addEventListener(
        'touchstart',
        (ev) => {
            if (ev.touches.length === 2) {
                const a = ev.touches[0];
                const b = ev.touches[1];
                pinchStartDist = Math.hypot(a.clientX - b.clientX, a.clientY - b.clientY);
                pinchStartScale = scale;
                pinchStartTx = tx;
                pinchStartTy = ty;
                pinchMidX = (a.clientX + b.clientX) / 2;
                pinchMidY = (a.clientY + b.clientY) / 2;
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
            }
        },
        { passive: false },
    );
    root.addEventListener('touchend', () => {
        pinchStartDist = 0;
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
            if (target.closest('.scu-fs-prompt-text')) {
                // 点文字：方便选中复制，不收起
                return;
            }
            if (target.closest('.scu-fs-prompt-copy')) {
                // 复制按钮自己处理，不收起遮罩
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
