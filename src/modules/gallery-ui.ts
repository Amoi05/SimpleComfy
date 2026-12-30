/**
 * 图库面板：展示所有生成过的图片，点击查看大图。
 *
 * 以「扫 images 目录」为准：图没了就不显示对应格子（不显示读取失败）。
 * 提示词从同名 md 里读；md 缺失就只显示图，不显示文字。
 *
 * 只内嵌在设置面板的「图库」页里（mountGallery），不再有独立浮窗入口。
 */

import { resyncSlots } from './chat-render';
import { getSettings, saveSettings } from './config';
import { downloadImageWithMeta, openFullscreenViewer, setJumpGalleryHook } from './fullscreen-viewer';
import { rebuildIndex, type RebuildPhase } from './rebuild-index';
import {
    deletePngBackups,
    ensureFavoritesLoaded,
    GALLERY_CHANGED_EVENT,
    isFavorite,
    listThumbKeys,
    loadImageBlob,
    loadMetaMd,
    loadSearchIndex,
    loadStampOwnerMap,
    loadThumbBlob,
    makeThumbnail,
    measurePngBackups,
    measureStorageUsage,
    parseMdPrompt,
    removeImageRecord,
    saveThumbBlob,
    toggleFavorite,
    FAVORITES_CHANGED_EVENT,
    type GalleryChangedDetail,
    type SearchIndexEntry,
} from './store';

/** 图库里的一张图。 */
interface GalleryItem {
    stamp: number;
    ext: string;
    prompt: string;
    user: string;
    char: string;
}

/** 目录里实际存在的图（全量，未筛选）。 */
let allItems: GalleryItem[] = [];

/** 图库数据是否已加载过（加载后不再每次进页重扫，靠增删事件增量同步）。 */
let dataLoaded = false;

/** 当前筛选后的展示集合（图库内嵌页用）。 */
let items: GalleryItem[] = [];

/** 当前筛选：user / char / date（空串表示不限）。 */
let filterUser = '';
let filterChar = '';
let filterDate = '';

/** 关键词搜索词（点击搜索才生效，空串表示不限）。 */
let filterKeyword = '';
/** 已生效的关键词（点搜索按钮后从输入框写入；打字不即时筛）。 */
let appliedKeyword = '';
/** 内存里的搜索索引：stamp → 可搜索字段（首次点搜索时懒加载一次）。 */
let searchIndex: Map<number, SearchIndexEntry> = new Map();
/** 搜索索引是否已加载：懒加载标记，避免重复读整表。 */
let searchIndexLoaded = false;

/** 是否只看收藏（收藏夹视图开关）。 */
let favoritesOnly = false;

/** 一天的时间戳字符串（YYYY-MM-DD），按本地时区取。 */
function stampToDay(stamp: number): string {
    const d = new Date(stamp);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 筛选栏是否展开（放大镜折叠开关）。 */
let filterOpen = false;

/** 外部注入的「切到图库并重渲染」回调（由 panel 侧提供，避免循环依赖）。 */
let switchToGalleryHook: (() => void) | null = null;

/** panel 初始化时注入切页回调。 */
export function setGallerySwitchHook(fn: () => void): void {
    switchToGalleryHook = fn;
}

/**
 * 关键词是否命中某张图的搜索索引：空格分词，每个词都要在
 * prompt / model / lora / negative 任一字段里出现（子串、已小写）。
 */
function keywordMatches(stamp: number, query: string): boolean {
    const entry = searchIndex.get(stamp);
    if (!entry) {
        return false;
    }
    const terms = query.split(/\s+/).filter(Boolean);
    if (!terms.length) {
        return true;
    }
    const hay = `${entry.prompt} ${entry.model} ${entry.lora} ${entry.negative}`;
    return terms.every((t) => hay.includes(t));
}

/**
 * 懒加载搜索索引：第一次真正需要关键词筛选时才读整表，之后走内存缓存。
 * 失败只记日志并标记已加载（空索引），不阻断图库。
 */
async function ensureSearchIndex(): Promise<void> {
    if (searchIndexLoaded) {
        return;
    }
    try {
        searchIndex = await loadSearchIndex();
    } catch (err) {
        console.warn('[scu] 读取搜索索引失败:', err);
        searchIndex = new Map();
    }
    searchIndexLoaded = true;
}

/** 按当前筛选从全量里挑出展示集合。 */
function applyFilter(): void {
    const kw = appliedKeyword.trim().toLowerCase();
    items = allItems.filter((it) => {
        if (favoritesOnly && !isFavorite(it.stamp)) {
            return false;
        }
        if (filterUser && it.user !== filterUser) {
            return false;
        }
        if (filterChar && it.char !== filterChar) {
            return false;
        }
        if (filterDate && stampToDay(it.stamp) !== filterDate) {
            return false;
        }
        if (kw && !keywordMatches(it.stamp, kw)) {
            return false;
        }
        return true;
    });
}

/**
 * 从日志页跳过来：设置筛选、回到第 1 页、切到图库 tab 并重渲染。
 * user / char / date 为空表示该维度不限（如「未归属」组合）。
 */
export function jumpToGallery(user: string, char: string, date = ''): void {
    filterUser = user;
    filterChar = char;
    filterDate = date;
    favoritesOnly = false;
    filterOpen = true;
    // 从日志跳过来是为了看筛选结果，顺手展开搜索面板（筛选栏在里面）
    settingsOpen = false;
    currentPage = 0;
    switchToGalleryHook?.();
}

// 全屏看图里点 user/char 标签跳图库：由本模块注入筛选+切页，避免模块循环依赖
setJumpGalleryHook((user, char) => jumpToGallery(user, char));


/** 缩略图 objectURL 缓存：时间戳 → url。同一张缩略图不重复 createObjectURL。 */
const thumbUrlCache = new Map<number, string>();

/**
 * 正在进行的缩略图任务：时间戳 → Promise<url|null>。
 * 用共享 Promise 去重（不是 Set + 轮询），保证并发取同一张图时都拿到同一个结果，
 * 绝不会因「别人正在生成」而提前返回 null 导致格子被误删（这是翻页泛白的根因）。
 */
const thumbTasks = new Map<number, Promise<string | null>>();

/** 多张图并行读取的并发上限。 */
const LOAD_CONCURRENCY = 8;

/**
 * 缩略图缓存「代次号」：每次 loadItems 重扫盘（点刷新 / 删除后）递增。
 * 在飞的懒生成任务完成后若发现代次已变，就不再往 thumbUrlCache 里塞 url——
 * 否则「旧任务」会把 url 写进刚清空的新缓存，与新一轮扫描交错（刷新瞬间闪白 / 重复读原图）。
 */
let thumbEpoch = 0;

/**
 * 图片实际所在的缩略图目录（data_root 下），各环境/平台一致。
 * 图片本体按 user×char 分表散在 blobs/<分组哈希>/，没有平铺的 blobs/images；
 * 图库网格用的 thumbs/<stamp>.jpg 是唯一固定位置，文件名即图库里的时间戳。
 */
const IMAGE_SUBDIR = '_tauritavern/extension-store/simplecomfy/blobs/thumbs';

/** 手机端展示用的示意路径（移动端无法打开系统文件夹，只作文案提示）。 */
const MOBILE_DIR_TEXT = '内部存储/Android/data/com.tauritavern.client/data/_tauritavern/extension-store/simplecomfy/blobs/thumbs';

/** 打开文件夹按钮图标（font-awesome）。 */
const OPEN_DIR_ICON = '<i class="fa-solid fa-folder-open"></i>';

/** 是否移动端（iOS / Android）。opener 插件在移动端不支持 openPath/revealItemInDir。 */
function isMobileClient(): boolean {
    return /Android|iPhone|iPad|iPod/i.test(navigator.userAgent);
}

/** 拿图片目录的 data_root；TT 环境走 get_runtime_paths，拿不到回退 resourceDir。 */
async function resolveDataRoot(): Promise<string | null> {
    const tauri = (window as unknown as {
        __TAURI__?: {
            core?: { invoke?: (cmd: string) => Promise<unknown> };
            path?: { resourceDir?: () => Promise<string> };
        };
    }).__TAURI__;
    // 优先权威命令：data_root 随安装版/portable/用户自选路径而变
    try {
        const r = (await tauri?.core?.invoke?.('get_runtime_paths')) as { data_root?: string } | undefined;
        if (r && typeof r.data_root === 'string' && r.data_root) {
            return r.data_root;
        }
    } catch {
        // 命令不可用时回退 resourceDir
    }
    try {
        return (await tauri?.path?.resourceDir?.()) ?? null;
    } catch {
        return null;
    }
}

/** 轻提示：优先用酒馆 toastr，退回 console。 */
function toast(msg: string, isError = false): void {
    try {
        const t = window.toastr;
        if (isError && typeof t?.error === 'function') {
            t.error(msg);
            return;
        }
        if (typeof t?.info === 'function') {
            t.info(msg);
            return;
        }
    } catch {
        /* ignore */
    }
    console.log('[scu]', msg);
}

/**
 * 唤起系统资源管理器定位到图片目录。
 * TT 环境才有 __TAURI__.opener；移动端 opener 不支持 openPath/reveal，直接提示。
 * 优先 openPath（真正进入目录），被宿主权限拦截时回退 revealItemInDir（打开父目录并选中该文件夹）。
 */
async function openImageDir(): Promise<void> {
    const tauri = (window as unknown as {
        __TAURI__?: {
            opener?: {
                openPath?: (p: string) => Promise<void>;
                revealItemInDir?: (p: string) => Promise<void>;
            };
        };
    }).__TAURI__;
    if (isMobileClient()) {
        // 移动端 opener 不支持打开文件夹：弹窗告知可能的存放路径
        try {
            window.alert(`移动端不支持打开系统文件夹，安卓手机可能存放在此路径：\n${MOBILE_DIR_TEXT}`);
        } catch {
            toast(`移动端不支持打开系统文件夹：${MOBILE_DIR_TEXT}`, true);
        }
        return;
    }
    if (!tauri?.opener) {
        toast('当前环境不支持打开文件夹（仅 TauriTavern 可用）', true);
        return;
    }
    try {
        const dataRoot = await resolveDataRoot();
        if (!dataRoot) {
            toast('无法获取数据目录', true);
            return;
        }
        const sep = dataRoot.includes('\\') ? '\\' : '/';
        const abs = `${dataRoot}${dataRoot.endsWith(sep) ? '' : sep}${IMAGE_SUBDIR.split('/').join(sep)}`;
        if (tauri.opener.openPath) {
            try {
                await tauri.opener.openPath(abs);
                return;
            } catch {
                // openPath 未获宿主授权（opener:allow-open-path），回退到 reveal
            }
        }
        if (tauri.opener.revealItemInDir) {
            await tauri.opener.revealItemInDir(abs);
            return;
        }
        toast('当前环境不支持打开文件夹（仅 TauriTavern 可用）', true);
    } catch (err) {
        toast(`打开图片目录失败：${err}`, true);
    }
}

/** 网格行数 / 列数、网格间距 / 圆角尺寸的 localStorage key（跨刷新保留）。 */
const ROWS_LS_KEY = 'scu-gallery-rows';
const COLS_LS_KEY = 'scu-gallery-cols';
const GRIDGAP_LS_KEY = 'scu-gallery-gridgap';
const RADIUS_LS_KEY = 'scu-gallery-radius';

/** 读整型 localStorage 配置，非法或缺失返回默认值。 */
function readNum(key: string, def: number, min: number): number {
    try {
        const n = parseInt(window.localStorage.getItem(key) ?? '', 10);
        if (Number.isFinite(n) && n >= min) {
            return n;
        }
    } catch {
        // localStorage 不可用就用默认值
    }
    return def;
}

/** 写整型 localStorage 配置（失败不影响本次会话）。 */
function writeNum(key: string, value: number): void {
    try {
        window.localStorage.setItem(key, String(value));
    } catch {
        // 写不进去也不影响本次会话
    }
}

/** 当前网格行数 / 列数（每页 = 行 × 列），跨刷新保留。 */
let rows = readNum(ROWS_LS_KEY, 5, 1);
let cols = readNum(COLS_LS_KEY, 5, 1);

/** 当前每页张数 = 行 × 列（两个入口共用）。 */
let pageSize = rows * cols;

/** 网格间距（px）、圆角（px），都跨刷新保留。 */
let gridGap = readNum(GRIDGAP_LS_KEY, 8, 0);
let thumbRadius = readNum(RADIUS_LS_KEY, 6, 0);

/** 设置面板（原「外观」+「更多」合并）是否展开（纯 UI 状态，不持久化）。 */
let settingsOpen = false;

/** 当前页码（0 起，两个入口共用）。 */
let currentPage = 0;

const CLOSE_ICON = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>';
/** 下载图标（向下箭头 + 托盘），跟全屏工具栏的下载图标同款。 */
const DOWNLOAD_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3v12"/><path d="m7 12 5 5 5-5"/><path d="M5 21h14"/></svg>';
/** 收藏星标（空心）。 */
const STAR_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.3l6.1-.7z"/></svg>';
/** 收藏星标（实心）。 */
const STAR_FILLED_ICON =
    '<svg viewBox="0 0 24 24" fill="currentColor" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M12 3l2.6 5.6 6.1.7-4.5 4.2 1.2 6-5.4-3-5.4 3 1.2-6L3.3 9.3l6.1-.7z"/></svg>';

/** 确认框：确认返回 true。 */
function confirmDialog(title: string, message: string): Promise<boolean> {
    return new Promise<boolean>((resolve) => {
        const mask = document.createElement('div');
        mask.className = 'scu-dialog-mask';
        mask.innerHTML = `
            <div class="scu-dialog scu-dialog-sm">
                <div class="scu-dialog-title">${title}</div>
                <div class="scu-dialog-text">${message}</div>
                <div class="scu-row scu-row-end">
                    <button class="scu-btn" data-scu-action="confirm-no">取消</button>
                    <button class="scu-btn scu-btn-danger" data-scu-action="confirm-yes">删除</button>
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

/**
 * 点「重建索引」：把目录里未入索引的 webp 补登记，完成后刷新网格并在进度窗口里展示结论。
 * 重建期间禁用按钮，并弹进度窗口（图多时避免看起来像卡死）；窗口不自动关闭，点确认才退出。
 */
async function doRebuildIndex(onDone: () => void): Promise<void> {
    const btn = document.querySelector<HTMLButtonElement>('[data-scu-action="rebuild-index"]');
    if (btn?.disabled) {
        return;
    }
    if (btn) {
        btn.disabled = true;
    }
    const mask = createRebuildProgress();
    const finish = (summary: string, isError: boolean): void => {
        finishRebuildProgress(mask, summary, isError, () => {
            mask.remove();
            if (btn) {
                btn.disabled = false;
            }
        });
    };
    try {
        const r = await rebuildIndex((phase, done, total, label) => {
            updateRebuildProgress(mask, phase, done, total, label);
        });
        finish(
            `图库新增${r.added}张，搜索索引新增${r.searchAdded}张，缩略图新增${r.thumbsCreated}张，删除${r.thumbsDeleted}张，无图md删除${r.mdDeleted}张`,
            false,
        );
        onDone();
        void resyncSlots();
    } catch (err) {
        console.error('[scu] 重建索引失败:', err);
        finish(`重建索引失败：${err}`, true);
    }
}

/** 把字节数格式化成可读体积（KB / MB / GB）。 */
function formatBytes(bytes: number): string {
    if (bytes < 1024) {
        return `${bytes} B`;
    }
    const kb = bytes / 1024;
    if (kb < 1024) {
        return `${kb.toFixed(1)} KB`;
    }
    const mb = kb / 1024;
    if (mb < 1024) {
        return `${mb.toFixed(1)} MB`;
    }
    return `${(mb / 1024).toFixed(2)} GB`;
}

/**
 * 清理 png 备份弹窗：先统计数量与占用，再提供清理范围【一周前】【一个月前】【全部】。
 * 删除只清 `.png`（webp / md 保留），完成后重扫网格（png 删了不影响图库，但顺手刷一次计数）。
 */
function openPngCleanDialog(onDone: () => void): void {
    const mask = document.createElement('div');
    mask.className = 'scu-dialog-mask';
    mask.innerHTML = `
        <div class="scu-dialog scu-dialog-sm">
            <div class="scu-dialog-title">清理 PNG 备份</div>
            <div class="scu-dialog-text" data-scu-role="png-stats">统计中…</div>
            <div class="scu-row scu-row-end">
                <button class="scu-btn scu-btn-danger" data-scu-action="png-w1" disabled>一周前</button>
                <button class="scu-btn scu-btn-danger" data-scu-action="png-m1" disabled>一个月前</button>
                <button class="scu-btn scu-btn-danger" data-scu-action="png-all" disabled>全部</button>
                <button class="scu-btn" data-scu-action="png-cancel">取消</button>
            </div>
        </div>
    `;
    document.body.appendChild(mask);
    const statsEl = mask.querySelector('[data-scu-role="png-stats"]') as HTMLElement;
    const dayBtns = ['png-w1', 'png-m1', 'png-all'].map(
        (a) => mask.querySelector(`[data-scu-action="${a}"]`) as HTMLButtonElement,
    );

    let items: Awaited<ReturnType<typeof measurePngBackups>>['items'] = [];
    let busy = false;

    void (async () => {
        try {
            const { count, bytes, items: scanned } = await measurePngBackups();
            items = scanned;
            if (!mask.isConnected) {
                return;
            }
            if (!count) {
                statsEl.textContent = '当前没有 png 备份。';
            } else {
                statsEl.textContent = `当前 png 备份共 ${count} 张，占用 ${formatBytes(bytes)}。选择要清理的范围：`;
                dayBtns.forEach((b) => {
                    b.disabled = false;
                });
            }
        } catch (err) {
            console.error('[scu] 统计 png 备份失败:', err);
            if (mask.isConnected) {
                statsEl.textContent = `统计失败：${err}`;
            }
        }
    })();

    const finish = (): void => mask.remove();

    mask.addEventListener('click', (ev) => {
        const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-scu-action]');
        if (!btn) {
            if (ev.target === mask) {
                finish();
            }
            return;
        }
        const action = btn.dataset.scuAction;
        if (action === 'png-cancel') {
            finish();
            return;
        }
        if (busy) {
            return;
        }
        const DAY = 24 * 60 * 60 * 1000;
        // days=0 表示全部（不按时间筛）
        const days = action === 'png-w1' ? 7 : action === 'png-m1' ? 30 : action === 'png-all' ? 0 : -1;
        if (days < 0) {
            return;
        }
        const cutoff = days ? Date.now() - days * DAY : Infinity;
        const targets = items.filter((it) => it.stamp < cutoff);
        if (!targets.length) {
            statsEl.textContent = days ? `没有超过 ${days} 天的 png 备份。` : '当前没有 png 备份。';
            return;
        }
        busy = true;
        dayBtns.forEach((b) => {
            b.disabled = true;
        });
        statsEl.textContent = `正在删除 ${targets.length} 张…`;
        void (async () => {
            try {
                const deleted = await deletePngBackups(targets);
                items = items.filter((it) => it.stamp >= cutoff);
                // 上面只按「超过该天数」删过一次；刷新剩余统计
                const rest = items.length;
                const label = days ? `超过 ${days} 天` : '全部';
                statsEl.textContent = `已删除 ${deleted} 张（${label}），剩余 ${rest} 张。`;
                toast(`已清理 ${deleted} 张 png 备份`);
                onDone();
            } catch (err) {
                console.error('[scu] 删除 png 备份失败:', err);
                statsEl.textContent = `删除失败：${err}`;
            } finally {
                busy = false;
                dayBtns.forEach((b) => {
                    b.disabled = false;
                });
            }
        })();
    });
}

/** 存储占用统计弹窗：点开后才开始逐个读文件统计大小，按分类显示结果。 */
function openStorageUsageDialog(): void {
    const mask = document.createElement('div');
    mask.className = 'scu-dialog-mask';
    mask.innerHTML = `
        <div class="scu-dialog scu-dialog-sm">
            <div class="scu-dialog-title">存储占用统计</div>
            <div class="scu-dialog-text" data-scu-role="storage-stats">统计中…</div>
            <div class="scu-hint">需逐个读取文件大小，图片较多时可能要等十几秒到几十秒。</div>
            <div class="scu-row scu-row-end">
                <button class="scu-btn" data-scu-action="storage-close">关闭</button>
            </div>
        </div>
    `;
    document.body.appendChild(mask);
    const statsEl = mask.querySelector('[data-scu-role="storage-stats"]') as HTMLElement;

    const finish = (): void => mask.remove();
    mask.addEventListener('click', (ev) => {
        const btn = (ev.target as HTMLElement).closest<HTMLElement>('[data-scu-action]');
        if (btn?.dataset.scuAction === 'storage-close') {
            finish();
            return;
        }
        if (ev.target === mask) {
            finish();
        }
    });

    void (async () => {
        try {
            const usage = await measureStorageUsage((done, total) => {
                if (!mask.isConnected) {
                    return;
                }
                statsEl.textContent = `统计中… ${done} / ${total}`;
            });
            if (!mask.isConnected) {
                return;
            }
            const row = (label: string, item: { count: number; bytes: number }): string =>
                `<div class="scu-storage-row"><span>${label}</span><span>${item.count} 个 · ${formatBytes(item.bytes)}</span></div>`;
            const rows = [
                row('生成图（webp）', usage.webp),
                row('png 备份', usage.png),
                row('参数文件（md）', usage.md),
                row('图库缩略图', usage.thumbs),
                row('lora 缩略图', usage.loraThumbs),
                row('lora 大图缓存', usage.loraImgs),
            ];
            if (usage.other.count) {
                rows.push(row('其它', usage.other));
            }
            statsEl.innerHTML =
                rows.join('') +
                `<div class="scu-storage-row scu-storage-total"><span>合计</span><span>${usage.total.count} 个 · ${formatBytes(usage.total.bytes)}</span></div>`;
        } catch (err) {
            console.error('[scu] 统计存储占用失败:', err);
            if (mask.isConnected) {
                statsEl.textContent = `统计失败：${err}`;
            }
        }
    })();
}

/** 建一个重建索引进度窗口（两排进度条：重建索引 / 缩略图清洗 + 阶段文案 + 结论 + 确认按钮），返回遮罩元素。 */
function createRebuildProgress(): HTMLElement {
    const mask = document.createElement('div');
    mask.className = 'scu-dialog-mask';
    mask.innerHTML = `
        <div class="scu-dialog scu-dialog-sm">
            <div class="scu-dialog-title">重建索引中…</div>
            <div class="scu-rebuild-row">
                <div class="scu-rebuild-label">重建索引</div>
                <div class="scu-rebuild-bar"><div class="scu-rebuild-fill" data-scu-fill="index"></div></div>
                <div class="scu-rebuild-text" data-scu-text="index">准备中…</div>
            </div>
            <div class="scu-rebuild-row">
                <div class="scu-rebuild-label">缩略图清洗</div>
                <div class="scu-rebuild-bar"><div class="scu-rebuild-fill" data-scu-fill="thumb"></div></div>
                <div class="scu-rebuild-text" data-scu-text="thumb">等待中…</div>
            </div>
            <div class="scu-rebuild-stage" data-scu-role="rebuild-stage">准备中…</div>
            <div class="scu-rebuild-result" data-scu-role="rebuild-result" style="display:none"></div>
            <div class="scu-rebuild-actions" data-scu-role="rebuild-actions" style="display:none">
                <button class="scu-btn scu-btn-primary" data-scu-action="rebuild-confirm">确认</button>
            </div>
        </div>
    `;
    document.body.appendChild(mask);
    return mask;
}

/** 更新进度窗口对应阶段的进度条、文字与当前阶段文案。 */
function updateRebuildProgress(mask: HTMLElement, phase: RebuildPhase, done: number, total: number, label?: string): void {
    const fill = mask.querySelector<HTMLElement>(`[data-scu-fill="${phase}"]`);
    const text = mask.querySelector<HTMLElement>(`[data-scu-text="${phase}"]`);
    const pct = total > 0 ? Math.round((done / total) * 100) : 100;
    if (fill) {
        fill.style.width = `${pct}%`;
    }
    if (text) {
        text.textContent = total > 0 ? `已处理 ${done} / ${total} 张（${pct}%）` : '无需处理';
    }
    if (label) {
        const stage = mask.querySelector<HTMLElement>('[data-scu-role="rebuild-stage"]');
        if (stage) {
            stage.textContent = label;
        }
    }
}

/** 重建结束：窗口不关闭，把结论写进窗口并显示确认按钮，点击确认才退出。 */
function finishRebuildProgress(mask: HTMLElement, summary: string, isError: boolean, onConfirm: () => void): void {
    const title = mask.querySelector<HTMLElement>('.scu-dialog-title');
    if (title) {
        title.textContent = isError ? '重建索引失败' : '重建索引完成';
    }
    const stage = mask.querySelector<HTMLElement>('[data-scu-role="rebuild-stage"]');
    if (stage) {
        stage.textContent = isError ? '处理中断' : '全部完成';
    }
    if (!isError) {
        mask.querySelectorAll<HTMLElement>('[data-scu-fill]').forEach((fill) => {
            fill.style.width = '100%';
        });
    }
    const result = mask.querySelector<HTMLElement>('[data-scu-role="rebuild-result"]');
    if (result) {
        result.style.display = '';
        result.textContent = summary;
        result.classList.toggle('scu-err', isError);
    }
    const actions = mask.querySelector<HTMLElement>('[data-scu-role="rebuild-actions"]');
    if (actions) {
        actions.style.display = '';
    }
    const confirmBtn = mask.querySelector<HTMLButtonElement>('[data-scu-action="rebuild-confirm"]');
    confirmBtn?.addEventListener('click', () => onConfirm());
}

/**
 * 清空缩略图缓存表（刻意不 revoke objectURL）。
 *
 * 缩略图是 320px 小图，全库常驻内存也只有几 MB，代价可以接受；
 * 反过来 revoke 极其危险：同一个 url 可能正被网格里的 <img> 引用，
 * 一旦撤销就白图（翻页泛白的根因）。页面卸载时浏览器会自动回收，不需要手动 revoke。
 */
function clearThumbCache(): void {
    thumbEpoch++;
    thumbUrlCache.clear();
}

/** 删除图库里的一张图，并通知正文槽位刷新。confirm=false 时不弹窗直接删。 */
async function deleteItem(it: GalleryItem, confirm = true): Promise<void> {
    if (isFavorite(it.stamp)) {
        toast('这张图已收藏，取消收藏后才能删除', true);
        return;
    }
    if (confirm) {
        const ok = await confirmDialog('删除这张图？', '图片、参数和正文里的记录会一起删除，无法恢复。');
        if (!ok) {
            return;
        }
    }
    try {
        await removeImageRecord(it.stamp, it.ext);
        void resyncSlots();
    } catch (err) {
        console.error('[scu] 删除图片失败:', err);
    }
}

/** 点开大图：全屏显示，左右可在整个图库里切换（首尾循环），底部可看提示词。 */
function openViewer(index: number): void {
    const list = items;
    const it = list[index];
    if (!it) {
        return;
    }
    openFullscreenViewer({
        loop: true,
        index,
        items: list.map((x) => ({
            stamp: x.stamp,
            ext: x.ext,
            load: () => loadImageBlob(x.stamp, x.ext),
            prompt: async () => {
                if (x.prompt) {
                    return x.prompt;
                }
                const md = await loadMetaMd(x.stamp);
                return (md ? parseMdPrompt(md) : null) ?? '';
            },
        })),
        onDelete: async (stamp, ext) => {
            await removeImageRecord(stamp, ext);
            void resyncSlots();
        },
    });
}

/**
 * 收集图库里所有已登记的图（以 gallery 为准，不再扫磁盘）。
 *
 * 图库网格不显示提示词，所以这一层**不读任何 md 文件**——
 * 之前对每张图串行 `loadMetaMd` 是首次进入卡好几秒的根因，全部删掉。
 * 提示词只在点开大图时才按需读那一张（openViewer 的 prompt 回调）。
 */
async function collectItems(): Promise<GalleryItem[]> {
    const owner = await loadStampOwnerMap();
    const out: GalleryItem[] = [];
    for (const [stamp, o] of owner) {
        out.push({ stamp, ext: 'webp', prompt: '', user: o.user, char: o.char });
    }
    return out;
}

/** 简单并发池：按 limit 并发执行一批异步任务，全部结束后 resolve。 */
async function runPool<T>(tasks: (() => Promise<T>)[], limit: number): Promise<void> {
    let cursor = 0;
    const runners: Promise<void>[] = [];
    const worker = async (): Promise<void> => {
        while (cursor < tasks.length) {
            const task = tasks[cursor++];
            try {
                await task();
            } catch (err) {
                console.warn('[scu] 图库加载任务出错:', err);
            }
        }
    };
    const n = Math.min(limit, tasks.length);
    for (let i = 0; i < n; i++) {
        runners.push(worker());
    }
    await Promise.all(runners);
}

/**
 * 取某张图的缩略图 URL（带缓存 + 并发去重）。
 *
 * - 已缓存：直接返回；
 * - 该图正在生成：复用同一个 Promise（并发取同一张图都等它，绝不提前返回 null）；
 * - 缩略图已存在：读 thumbs blob，缓存 url；
 * - 缩略图不存在：读原图 → 缩成缩略图 → 存 thumbs（后台懒生成），本次直接用缩略图 url；
 *   生成失败退化为原图的 url；原图都读不出才返回 null。
 *
 * thumbs 已存在时才走缩略图路径，旧图首次打开会懒生成。
 */
function getThumbUrl(it: GalleryItem, hasThumb: boolean): Promise<string | null> {
    const cached = thumbUrlCache.get(it.stamp);
    if (cached) {
        return Promise.resolve(cached);
    }
    const running = thumbTasks.get(it.stamp);
    if (running) {
        return running;
    }
    const task = (async (): Promise<string | null> => {
        // 记下这次任务属于哪个代次：若期间 loadItems 重扫过盘（代次变了），
        // 就不再把 url 塞进 thumbUrlCache（塞了会污染新一轮的缓存）。
        const epoch = thumbEpoch;
        const cacheUrl = (url: string): void => {
            if (epoch === thumbEpoch) {
                thumbUrlCache.set(it.stamp, url);
            }
        };
        if (hasThumb) {
            try {
                const blob = await loadThumbBlob(it.stamp);
                const url = URL.createObjectURL(blob);
                cacheUrl(url);
                return url;
            } catch (err) {
                console.warn('[scu] 读缩略图失败，退化为原图:', it.stamp, err);
            }
        }
        // 没有缩略图（旧图）：懒生成一次，存起来给下次用；本次直接用生成的缩略图。
        try {
            const orig = await loadImageBlob(it.stamp, it.ext);
            const thumb = await makeThumbnail(orig);
            if (thumb) {
                const url = URL.createObjectURL(thumb);
                cacheUrl(url);
                void saveThumbBlob(it.stamp, thumb).catch((err) => console.warn('[scu] 回存缩略图失败:', err));
                // 补登记：本会话内这张图已有缩略图，再翻回来就不必重走「原图懒生成」路径。
                presentThumbs.add(it.stamp);
                return url;
            }
            // 缩略图生成失败：退回原图
            const url = URL.createObjectURL(orig);
            cacheUrl(url);
            return url;
        } catch (err) {
            console.warn('[scu] 图库图片不可读，跳过:', it.stamp, err);
            return null;
        } finally {
            thumbTasks.delete(it.stamp);
        }
    })();
    thumbTasks.set(it.stamp, task);
    return task;
}

/** 已查过的「哪些 stamp 有缩略图」集合；重扫时才刷新。 */
let presentThumbs = new Set<number>();

/** 扫描图库条目（重扫盘），并刷新缩略图索引缓存。 */
async function loadItems(): Promise<void> {
    clearThumbCache();
    await ensureFavoritesLoaded();
    allItems = (await collectItems()).sort((a, b) => b.stamp - a.stamp);
    applyFilter();
    try {
        presentThumbs = await listThumbKeys();
    } catch (err) {
        console.warn('[scu] 读取缩略图索引失败:', err);
        presentThumbs = new Set<number>();
    }
    dataLoaded = true;
}

/**
 * 只渲染当前页格子（不重扫盘、不清缓存）。
 * 翻页 / 跳页 / 改每页张数走这里，缩略图 objectURL 保持有效，命中缓存时同步补图不闪白。
 */
async function renderCurrentPage(container: HTMLElement): Promise<void> {
    if (!items.length) {
        const filtering = !!(filterUser || filterChar || filterDate || favoritesOnly || appliedKeyword);
        const msg = favoritesOnly && allItems.length
            ? '还没有收藏的图片'
            : filtering
              ? '没有符合筛选条件的图片'
              : '还没有生成过图片';
        container.innerHTML = `<div class="scu-hint scu-gallery-empty">${msg}</div>`;
        return;
    }
    // 页码夹在合法范围内
    const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
    currentPage = Math.min(Math.max(currentPage, 0), totalPages - 1);
    const start = currentPage * pageSize;
    const pageItems = items.slice(start, start + pageSize);

    const cells: string[] = [];
    // 命中缓存的缩略图直接把 <img> 拼进 HTML，一次 replaceChildren 原子替换 → 翻页零间隙，不闪白。
    // 未命中的先留空占位，再异步补图。
    const cellBtn = (idx: number): string => {
        const mode = getSettings().galleryActionBtn;
        if (mode === 'delete') {
            return `<button class="scu-gallery-del" data-scu-action="gallery-delete" data-scu-gallery-idx="${idx}" title="删除这张图">${CLOSE_ICON}</button>`;
        }
        if (mode === 'download') {
            return `<button class="scu-gallery-del scu-gallery-dl" data-scu-action="gallery-download" data-scu-gallery-idx="${idx}" title="下载这张图">${DOWNLOAD_ICON}</button>`;
        }
        return '';
    };
    // 右上角收藏星标：受设置 showFavBtn 控制；已收藏显示实心
    const favBtn = (idx: number, it: GalleryItem): string => {
        if (!getSettings().showFavBtn) {
            return '';
        }
        const fav = isFavorite(it.stamp);
        return `<button class="scu-gallery-fav${fav ? ' scu-fav-on' : ''}" data-scu-action="gallery-fav" data-scu-gallery-idx="${idx}" title="${fav ? '取消收藏' : '收藏'}">${fav ? STAR_FILLED_ICON : STAR_ICON}</button>`;
    };
    const pending: { idx: number; it: GalleryItem }[] = [];
    pageItems.forEach((it, i) => {
        const idx = start + i;
        const cached = thumbUrlCache.get(it.stamp);
        if (cached) {
            cells.push(`
            <div class="scu-gallery-cell" data-scu-gallery-idx="${idx}">
                <div class="scu-gallery-thumb" data-scu-role="thumb">
                    <img class="scu-gallery-img" src="${cached}" alt="" data-scu-gallery-img="${idx}">
                    ${favBtn(idx, it)}
                    ${cellBtn(idx)}
                </div>
            </div>
        `);
            return;
        }
        pending.push({ idx, it });
        cells.push(`
            <div class="scu-gallery-cell" data-scu-gallery-idx="${idx}">
                <div class="scu-gallery-thumb" data-scu-role="thumb">
                    ${favBtn(idx, it)}
                    ${cellBtn(idx)}
                </div>
            </div>
        `);
    });
    container.innerHTML = `<div class="scu-gallery-grid">${cells.join('')}</div>`;
    // 拼进 HTML 的 img 也要绑点击（打开大图）
    container.querySelectorAll<HTMLImageElement>('[data-scu-gallery-img]').forEach((img) => {
        const idx = parseInt(img.dataset.scuGalleryImg ?? '-1', 10);
        img.addEventListener('click', () => openViewer(idx));
    });

    if (!pending.length) {
        return;
    }

    const attach = (idx: number, url: string): void => {
        const cell = container.querySelector(`[data-scu-gallery-idx="${idx}"]`) as HTMLElement | null;
        const thumb = cell?.querySelector('[data-scu-role="thumb"]') as HTMLElement | null;
        if (!cell || !thumb) {
            return;
        }
        const img = document.createElement('img');
        img.className = 'scu-gallery-img';
        img.src = url;
        img.alt = '';
        img.addEventListener('click', () => openViewer(idx));
        thumb.insertBefore(img, thumb.firstChild);
    };

    const tasks: (() => Promise<void>)[] = pending.map(({ idx, it }) => async () => {
        const url = await getThumbUrl(it, presentThumbs.has(it.stamp));
        if (!url) {
            const cell = container.querySelector(`[data-scu-gallery-idx="${idx}"]`) as HTMLElement | null;
            cell?.remove();
            return;
        }
        attach(idx, url);
    });
    await runPool(tasks, LOAD_CONCURRENCY);
}

/**
 * 渲染图库内容。
 * forceReload=true（首次 / 点刷新 / 删除后）重新扫盘并清缩略图缓存；翻页传 false 直接用缓存 allItems。
 * 两者都重新套一次筛选：筛选条件可能在翻页/清筛选时变了，allItems 不变但 items 要重算。
 */
async function renderGrid(container: HTMLElement, forceReload: boolean): Promise<void> {
    if (forceReload) {
        await loadItems();
    } else {
        applyFilter();
    }
    await renderCurrentPage(container);
}

/** 刷新顶部工具栏里的计数 / 页码显示（两个入口共用）。 */
function updatePagerUi(scope: ParentNode): void {
    const total = items.length;
    const totalPages = Math.max(1, Math.ceil(total / pageSize));
    const page = Math.min(Math.max(currentPage, 0), totalPages - 1);
    const filtering = !!(filterUser || filterChar || filterDate || favoritesOnly || appliedKeyword);
    const countText = filtering ? `共 ${total} 张（已筛选，全库 ${allItems.length} 张）` : `共 ${total} 张图片`;
    scope.querySelectorAll<HTMLElement>('[data-scu-role="gallery-count"]').forEach((el) => {
        el.textContent = countText;
    });
    scope.querySelectorAll<HTMLElement>('[data-scu-role="gallery-pageno"]').forEach((el) => {
        el.textContent = `/ ${totalPages}`;
    });
    scope.querySelectorAll<HTMLButtonElement>('[data-scu-action="gallery-prev"]').forEach((el) => {
        el.disabled = page <= 0;
    });
    scope.querySelectorAll<HTMLButtonElement>('[data-scu-action="gallery-next"]').forEach((el) => {
        el.disabled = page >= totalPages - 1;
    });
    scope.querySelectorAll<HTMLInputElement>('[data-scu-role="gallery-jump"]').forEach((el) => {
        el.value = String(page + 1);
        el.max = String(totalPages);
    });
    // 行数 / 列数 / 网格间距 / 圆角框始终回显当前值，避免刷新后空白
    scope.querySelectorAll<HTMLInputElement>('[data-scu-role="gallery-rows"]').forEach((el) => {
        el.value = String(rows);
    });
    scope.querySelectorAll<HTMLInputElement>('[data-scu-role="gallery-cols"]').forEach((el) => {
        el.value = String(cols);
    });
    scope.querySelectorAll<HTMLInputElement>('[data-scu-role="gallery-gridgap"]').forEach((el) => {
        el.value = String(gridGap);
    });
    scope.querySelectorAll<HTMLInputElement>('[data-scu-role="gallery-radius"]').forEach((el) => {
        el.value = String(thumbRadius);
    });
}

let currentRefresh: (() => void) | null = null;

/** 同步两个互斥面板（设置 / 搜索）的显示与按钮高亮。 */
function syncToolbarPanels(root: HTMLElement): void {
    const set = (sel: string, open: boolean): void => {
        const el = root.querySelector<HTMLElement>(sel);
        if (el) {
            el.style.display = open ? '' : 'none';
        }
    };
    set('.scu-gallery-settings-panel', settingsOpen);
    set('.scu-gallery-search', filterOpen);
    root.querySelector('.scu-gallery-settings-btn')?.classList.toggle('scu-open', settingsOpen);
    const filterBtn = root.querySelector('.scu-gallery-filter-btn');
    if (filterBtn) {
        const hasFilter = !!(filterUser || filterChar || filterDate || appliedKeyword);
        filterBtn.classList.toggle('scu-gallery-filter-active', filterOpen || hasFilter);
    }
}

/**
 * 图库容器上的交互委托（独立面板和内嵌页共用）：删除、翻页、跳页、每页张数、刷新、筛选、更多。
 * refreshPage：翻页/跳页/改每页张数/筛选，只用缓存（不重扫盘、不清缩略图缓存）。
 * refreshAll：刷新按钮 / 删除后，重扫盘并清缓存。
 * rerenderFilterBar：筛选变化后重建筛选栏（user/char 下拉联动）。
 * relayoutGrid：只改网格尺寸样式，不重新加载缩略图。
 */
function bindGalleryActions(
    root: HTMLElement,
    refreshPage: () => void,
    refreshAll: () => void,
    rerenderFilterBar: () => void,
): void {
    const relayoutGrid = (): void => {
        applyGridStyle(root);
    };
    root.addEventListener('click', (ev) => {
        const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-scu-action]');
        if (!el) {
            return;
        }
        const action = el.dataset.scuAction;
        if (action === 'gallery-delete') {
            // 阻止冒泡到缩略图，避免删完又打开大图
            ev.stopPropagation();
            const idx = parseInt(el.dataset.scuGalleryIdx ?? '-1', 10);
            const it = items[idx];
            if (!it) {
                return;
            }
            void deleteItem(it, getSettings().confirmDelete);
            return;
        }
        if (action === 'gallery-download') {
            // 阻止冒泡到缩略图，避免下载又打开大图
            ev.stopPropagation();
            const idx = parseInt(el.dataset.scuGalleryIdx ?? '-1', 10);
            const it = items[idx];
            if (!it) {
                return;
            }
            void downloadImageWithMeta({ stamp: it.stamp, ext: it.ext, load: () => loadImageBlob(it.stamp, it.ext) }).catch(
                (err) => console.warn('[scu] 下载图片失败:', err),
            );
            return;
        }
        if (action === 'gallery-fav') {
            // 阻止冒泡到缩略图，避免收藏又打开大图
            ev.stopPropagation();
            const idx = parseInt(el.dataset.scuGalleryIdx ?? '-1', 10);
            const it = items[idx];
            if (!it) {
                return;
            }
            void toggleFavorite(it.stamp).then((fav) => {
                const btn = el as HTMLElement;
                btn.classList.toggle('scu-fav-on', fav);
                btn.title = fav ? '取消收藏' : '收藏';
                btn.innerHTML = fav ? STAR_FILLED_ICON : STAR_ICON;
                // 在「只看收藏」视图里取消收藏后要刷新，让这张图消失
                if (favoritesOnly) {
                    refreshPage();
                }
            });
            return;
        }
        if (action === 'gallery-prev') {
            ev.stopPropagation();
            if (currentPage > 0) {
                currentPage -= 1;
                refreshPage();
            }
            return;
        }
        if (action === 'gallery-next') {
            ev.stopPropagation();
            currentPage += 1;
            refreshPage();
            return;
        }
        if (action === 'gallery-refresh') {
            ev.stopPropagation();
            refreshAll();
            return;
        }
        if (action === 'gallery-filter-toggle') {
            ev.stopPropagation();
            const next = !filterOpen;
            filterOpen = next;
            settingsOpen = false;
            syncToolbarPanels(root);
            // 第一次展开搜索面板时，把筛选栏 HTML 生出来（之前为空槽）
            if (next) {
                const slot = root.querySelector('.scu-gallery-filter-slot');
                if (slot && !slot.querySelector('.scu-gallery-filter-wrap')) {
                    slot.innerHTML = filterBarHtml();
                }
            }
            return;
        }
        if (action === 'gallery-action-mode') {
            ev.stopPropagation();
            const v = el.dataset.scuActionVal;
            if (v !== 'none' && v !== 'download' && v !== 'delete') {
                return;
            }
            const s = getSettings();
            if (s.galleryActionBtn === v) {
                return;
            }
            s.galleryActionBtn = v;
            saveSettings(s);
            // 分段高亮立即切换
            root.querySelectorAll<HTMLElement>('.scu-gallery-action-opt').forEach((o) => {
                o.classList.toggle('scu-gallery-action-on', o.dataset.scuActionVal === v);
            });
            refreshPage();
            return;
        }
        if (action === 'gallery-fav-toggle') {
            ev.stopPropagation();
            favoritesOnly = !favoritesOnly;
            currentPage = 0;
            const btn = root.querySelector('.scu-gallery-fav-mode');
            if (btn) {
                btn.classList.toggle('scu-open', favoritesOnly);
                btn.classList.toggle('scu-gallery-filter-active', favoritesOnly);
                btn.classList.toggle('scu-gallery-fav-active', favoritesOnly);
            }
            refreshPage();
            return;
        }
        if (action === 'gallery-keyword-search') {
            ev.stopPropagation();
            // 从输入框读当前值写入生效关键词（点击搜索才筛，打字不触发）
            const input = root.querySelector<HTMLInputElement>('.scu-gallery-keyword-input');
            filterKeyword = input ? input.value : filterKeyword;
            appliedKeyword = filterKeyword;
            currentPage = 0;
            // 同步「清除筛选」按钮的可用状态（搜索后它才该可点）
            rerenderFilterBar();
            // 懒加载：第一次搜索才读搜索索引，读完再刷新
            void ensureSearchIndex().then(() => refreshPage());
            return;
        }
        if (action === 'gallery-filter-clear') {
            ev.stopPropagation();
            // 只清 user / char / 日期这行的选择，不动搜索词
            filterUser = '';
            filterChar = '';
            filterDate = '';
            currentPage = 0;
            rerenderFilterBar();
            refreshPage();
            return;
        }
        if (action === 'rebuild-index') {
            ev.stopPropagation();
            void doRebuildIndex(refreshAll);
            return;
        }
        if (action === 'clean-png') {
            ev.stopPropagation();
            openPngCleanDialog(refreshAll);
            return;
        }
        if (action === 'storage-usage') {
            ev.stopPropagation();
            openStorageUsageDialog();
            return;
        }
        if (action === 'gallery-open-dir') {
            ev.stopPropagation();
            void openImageDir();
            return;
        }
        if (action === 'gallery-confirm-label') {
            // label 内的 input 被 pointer-events:none + 零尺寸，靠 label 转发点击在部分主题/嵌套下不生效，这里直接翻转
            const box = (el as HTMLElement).querySelector<HTMLInputElement>('input[type="checkbox"]');
            if (!box) {
                return;
            }
            ev.preventDefault();
            box.checked = !box.checked;
            box.dispatchEvent(new Event('change', { bubbles: true }));
            return;
        }
        if (action === 'gallery-settings-toggle') {
            ev.stopPropagation();
            settingsOpen = !settingsOpen;
            filterOpen = false;
            syncToolbarPanels(root);
            return;
        }
    }, true);

    root.addEventListener('change', (ev) => {
        const el = ev.target as HTMLElement;
        if (el.dataset.scuSetting === 'downloadMetaMd' && el instanceof HTMLInputElement) {
            ev.stopPropagation();
            const s = getSettings();
            s.downloadMetaMd = el.checked;
            saveSettings(s);
            return;
        }
        if (el.dataset.scuSetting === 'showFavBtn' && el instanceof HTMLInputElement) {
            ev.stopPropagation();
            const s = getSettings();
            s.showFavBtn = el.checked;
            saveSettings(s);
            refreshPage();
            return;
        }
        if (el.dataset.scuRole === 'gallery-radius') {
            ev.stopPropagation();
            const n = parseInt((el as HTMLInputElement).value, 10);
            if (Number.isFinite(n) && n >= 0) {
                thumbRadius = Math.min(n, 40);
                writeNum(RADIUS_LS_KEY, thumbRadius);
                relayoutGrid();
            }
            return;
        }
        if (el.dataset.scuRole === 'filter-user') {
            ev.stopPropagation();
            filterUser = (el as HTMLSelectElement).value;
            // 选了 user 后，char 若是该 user 下不存在的值就清掉
            if (filterUser && filterChar) {
                const exists = allItems.some((it) => it.user === filterUser && it.char === filterChar);
                if (!exists) {
                    filterChar = '';
                }
            }
            currentPage = 0;
            rerenderFilterBar();
            refreshPage();
            return;
        }
        if (el.dataset.scuRole === 'filter-char') {
            ev.stopPropagation();
            filterChar = (el as HTMLSelectElement).value;
            if (filterChar && filterUser) {
                const exists = allItems.some((it) => it.user === filterUser && it.char === filterChar);
                if (!exists) {
                    filterUser = '';
                }
            }
            currentPage = 0;
            rerenderFilterBar();
            refreshPage();
            return;
        }
        if (el.dataset.scuRole === 'filter-date') {
            ev.stopPropagation();
            filterDate = (el as HTMLSelectElement).value;
            currentPage = 0;
            rerenderFilterBar();
            refreshPage();
            return;
        }
        if (el.dataset.scuRole === 'gallery-rows') {
            ev.stopPropagation();
            const n = parseInt((el as HTMLInputElement).value, 10);
            if (Number.isFinite(n) && n >= 1) {
                rows = n;
                writeNum(ROWS_LS_KEY, rows);
                pageSize = rows * cols;
                currentPage = 0;
                refreshPage();
            }
            return;
        }
        if (el.dataset.scuRole === 'gallery-cols') {
            ev.stopPropagation();
            const n = parseInt((el as HTMLInputElement).value, 10);
            if (Number.isFinite(n) && n >= 1) {
                cols = n;
                writeNum(COLS_LS_KEY, cols);
                pageSize = rows * cols;
                currentPage = 0;
                relayoutGrid();
                refreshPage();
            }
            return;
        }
        if (el.dataset.scuRole === 'gallery-gridgap') {
            ev.stopPropagation();
            const n = parseInt((el as HTMLInputElement).value, 10);
            if (Number.isFinite(n) && n >= 0) {
                gridGap = Math.min(n, 40);
                writeNum(GRIDGAP_LS_KEY, gridGap);
                relayoutGrid();
            }
            return;
        }
        if (el.dataset.scuRole === 'gallery-jump') {
            ev.stopPropagation();
            const n = parseInt((el as HTMLInputElement).value, 10);
            const totalPages = Math.max(1, Math.ceil(items.length / pageSize));
            if (Number.isFinite(n) && n >= 1) {
                currentPage = Math.min(n - 1, totalPages - 1);
                refreshPage();
            } else {
                // 输入非法：回显成当前页
                updatePagerUi(root);
            }
        }
    });

    // 关键词输入框：只记录输入值，不即时筛（点「搜索」按钮才生效）
    root.addEventListener('input', (ev) => {
        const el = ev.target as HTMLElement;
        if (!(el instanceof HTMLInputElement)) {
            return;
        }
        if (el.dataset.scuRole === 'filter-keyword') {
            filterKeyword = el.value;
        }
    });

    // 关键词输入框回车 = 点搜索
    root.addEventListener('keydown', (ev) => {
        const el = ev.target as HTMLElement;
        if (!(el instanceof HTMLInputElement) || el.dataset.scuRole !== 'filter-keyword') {
            return;
        }
        if (ev.key === 'Enter') {
            ev.preventDefault();
            ev.stopPropagation();
            filterKeyword = el.value;
            appliedKeyword = filterKeyword;
            currentPage = 0;
            rerenderFilterBar();
            void ensureSearchIndex().then(() => refreshPage());
        }
    });
}

/** 图库「删除前确认」开关 HTML（滑块样式，跟 Lora 已选一致）。 */
export function deleteConfirmToggleHtml(): string {
    return `
        <label class="scu-gallery-confirm" data-scu-action="gallery-confirm-label" title="删除图片前先确认">
            <input type="checkbox" data-scu-setting="confirmDelete" ${getSettings().confirmDelete ? 'checked' : ''}>
            <span class="scu-lora-switch-track"><span class="scu-lora-switch-knob"></span></span>
            <span class="scu-gallery-confirm-text">删除前确认</span>
        </label>
    `;
}

/** 图库右下角按钮模式：三选一分段滑块【删除】【下载】【不显示】。 */
function galleryActionSelectHtml(): string {
    const cur = getSettings().galleryActionBtn;
    const seg = (v: string, label: string): string =>
        `<button class="scu-gallery-action-opt${cur === v ? ' scu-gallery-action-on' : ''}" data-scu-action="gallery-action-mode" data-scu-action-val="${v}">${label}</button>`;
    return `
        <span class="scu-gallery-action-seg" title="每张图右下角显示什么按钮">
            ${seg('delete', '删除')}
            ${seg('download', '下载')}
            ${seg('none', '不显示')}
        </span>
    `;
}

/** 图库「下载提示词」开关 HTML（同删除前确认样式）。 */
function downloadMetaToggleHtml(): string {
    return `
        <label class="scu-gallery-confirm" data-scu-action="gallery-confirm-label" title="下载图片时连带 .md 提示词">
            <input type="checkbox" data-scu-setting="downloadMetaMd" ${getSettings().downloadMetaMd ? 'checked' : ''}>
            <span class="scu-lora-switch-track"><span class="scu-lora-switch-knob"></span></span>
            <span class="scu-gallery-confirm-text">下载提示词</span>
        </label>
    `;
}

/** 图库「显示收藏按钮」开关 HTML（同删除前确认样式）。 */
function showFavToggleHtml(): string {
    return `
        <label class="scu-gallery-confirm" data-scu-action="gallery-confirm-label" title="图库格子右上角显示收藏星标">
            <input type="checkbox" data-scu-setting="showFavBtn" ${getSettings().showFavBtn ? 'checked' : ''}>
            <span class="scu-lora-switch-track"><span class="scu-lora-switch-knob"></span></span>
            <span class="scu-gallery-confirm-text">收藏</span>
        </label>
    `;
}

/** 刷新按钮（font-awesome 图标）。 */
const REFRESH_ICON = '<i class="fa-solid fa-rotate-right"></i>';

/** 重建索引按钮图标（内联 SVG，stroke 风格：把散落的图重新归入索引）。 */
const REBUILD_ICON =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7V4h16v3"/><path d="M9 20h6"/><path d="M12 4v16"/><circle cx="12" cy="12" r="2"/></svg>';

/** 清理 png 备份图标（垃圾桶 + 斜线，示意清理存档）。 */
const CLEAN_PNG_ICON =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 6h18"/><path d="M8 6V4h8v2"/><path d="M19 6l-1 14H6L5 6"/><path d="M9 11l6 6"/><path d="M15 11l-6 6"/></svg>';

/** 存储占用统计图标（数据库圆柱，示意本地存储）。 */
const STORAGE_ICON =
    '<svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><ellipse cx="12" cy="5" rx="8" ry="3"/><path d="M4 5v14c0 1.7 3.6 3 8 3s8-1.3 8-3V5"/><path d="M4 12c0 1.7 3.6 3 8 3s8-1.3 8-3"/></svg>';

/** 放大镜图标（搜索按钮，font-awesome）。 */
const SEARCH_ICON = '<i class="fa-solid fa-magnifying-glass"></i>';

/** 设置按钮图标（齿轮，font-awesome）。 */
const SETTINGS_ICON = '<i class="fa-solid fa-gear"></i>';

/** HTML 转义（筛选下拉的选项文本 / 值）。 */
function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

/** 从全量图纸里提取去重的 user / char 列表，供筛选下拉用。 */
function filterOptions(): { users: string[]; chars: string[] } {
    const users = new Set<string>();
    const chars = new Set<string>();
    for (const it of allItems) {
        if (it.user) {
            users.add(it.user);
        }
        if (it.char) {
            chars.add(it.char);
        }
    }
    return {
        users: [...users].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')),
        chars: [...chars].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')),
    };
}

/** 一个 <option> 列表 HTML，selected 命中当前值时高亮。 */
function optionsHtml(list: Array<{ value: string; label: string }>, selected: string): string {
    // 头项（value=""）代表「不过滤」，统一叫「全部」
    const head = '<option value="">全部</option>';
    return (
        head +
        list
            .map((o) => `<option value="${escapeHtml(o.value)}"${o.value === selected ? ' selected' : ''}>${escapeHtml(o.label)}</option>`)
            .join('')
    );
}

/** 筛选栏 HTML（放大镜展开后显示）。 */
function filterBarHtml(): string {
    const { users, chars } = filterOptions();
    // 已选 user 时，char 下拉只列该 user 下出现过的 char；反之亦然
    const charPool = filterUser ? [...new Set(allItems.filter((it) => it.user === filterUser).map((it) => it.char))].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')) : chars;
    const userPool = filterChar ? [...new Set(allItems.filter((it) => it.char === filterChar).map((it) => it.user))].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN')) : users;
    const userOpts = optionsHtml(userPool.map((u) => ({ value: u, label: u })), filterUser);
    const charOpts = optionsHtml(charPool.map((c) => ({ value: c, label: c })), filterChar);
    // 日期下拉：所有有图的日期，新→旧
    const dates = [...new Set(allItems.map((it) => stampToDay(it.stamp)))].sort((a, b) => b.localeCompare(a));
    const dateOpts = optionsHtml(dates.map((d) => ({ value: d, label: d })), filterDate);
    const rowHasFilter = !!(filterUser || filterChar || filterDate);
    return `
        <div class="scu-gallery-filter-wrap">
            <div class="scu-gallery-keyword">
                <input class="scu-input scu-gallery-keyword-input" type="text" placeholder="搜索关键词 / lora / 模型 / 负面词…" data-scu-role="filter-keyword" value="${escapeHtml(filterKeyword)}">
                <button class="scu-btn scu-gallery-keyword-btn" data-scu-action="gallery-keyword-search">搜索</button>
            </div>
            <div class="scu-gallery-filter">
                <label class="scu-gallery-filter-item">user
                    <select class="scu-input scu-gallery-filter-select" data-scu-role="filter-user">${userOpts}</select>
                </label>
                <label class="scu-gallery-filter-item">char
                    <select class="scu-input scu-gallery-filter-select" data-scu-role="filter-char">${charOpts}</select>
                </label>
                <label class="scu-gallery-filter-item">日期
                    <select class="scu-input scu-gallery-filter-select" data-scu-role="filter-date">${dateOpts}</select>
                </label>
                <button class="scu-btn scu-gallery-filter-clear" data-scu-action="gallery-filter-clear"${rowHasFilter ? '' : ' disabled'}>清除筛选</button>
            </div>
        </div>
    `;
}

/**
 * 图库顶部工具栏 HTML（内嵌页使用）。
 * 常显：左 [◀ (m) /n ▶]  右 [刷新][文件夹][设置][搜索][收藏]
 * 两个面板（设置 / 搜索）互斥展开。
 */
export function galleryToolbarHtml(): string {
    const hasFilter = !!(filterUser || filterChar || filterDate || appliedKeyword);
    return `
        <div class="scu-gallery-toolbar">
            <div class="scu-gallery-toolbar-row">
                <div class="scu-gallery-row-left">
                    <button class="scu-btn scu-btn-icon" data-scu-action="gallery-prev" title="上一页">
                        <i class="fa-solid fa-chevron-left"></i>
                    </button>
                    <input class="scu-input scu-input-num scu-gallery-jump" type="number" min="1" data-scu-role="gallery-jump" title="直接跳到第几页">
                    <span class="scu-hint scu-gallery-pageno" data-scu-role="gallery-pageno">1 / 1</span>
                    <button class="scu-btn scu-btn-icon" data-scu-action="gallery-next" title="下一页">
                        <i class="fa-solid fa-chevron-right"></i>
                    </button>
                </div>
                <div class="scu-gallery-row-right">
                    <button class="scu-btn scu-btn-icon scu-gallery-refresh" data-scu-action="gallery-refresh" title="刷新">${REFRESH_ICON}</button>
                    ${
                        isMobileClient()
                            ? ''
                            : `<button class="scu-btn scu-btn-icon scu-gallery-opendir" data-scu-action="gallery-open-dir" title="打开图片文件夹">${OPEN_DIR_ICON}</button>`
                    }
                    <button class="scu-btn scu-btn-icon scu-gallery-settings-btn${settingsOpen ? ' scu-open' : ''}" data-scu-action="gallery-settings-toggle" title="设置">${SETTINGS_ICON}</button>
                    <button class="scu-btn scu-btn-icon scu-gallery-filter-btn${filterOpen || hasFilter ? ' scu-gallery-filter-active' : ''}" data-scu-action="gallery-filter-toggle" title="搜索筛选">${SEARCH_ICON}</button>
                    <button class="scu-btn scu-btn-icon scu-gallery-fav-mode${favoritesOnly ? ' scu-open scu-gallery-filter-active' : ''}" data-scu-action="gallery-fav-toggle" title="只看收藏（收藏夹）">
                        <i class="fa-solid fa-star"></i>
                    </button>
                </div>
            </div>
            <div class="scu-gallery-more scu-gallery-settings-panel"${settingsOpen ? '' : ' style="display:none"'}>
                <div class="scu-gallery-more-row">
                    <label class="scu-gallery-num-field">显示
                        <input class="scu-input scu-input-num scu-gallery-jump" type="number" min="1" data-scu-role="gallery-rows">
                        <span>行</span>
                        <input class="scu-input scu-input-num scu-gallery-jump" type="number" min="1" data-scu-role="gallery-cols">
                        <span>列</span>
                    </label>
                    <label class="scu-gallery-num-field">网格间距
                        <input class="scu-input scu-input-num scu-gallery-jump" type="number" min="0" max="40" data-scu-role="gallery-gridgap">
                        <span>px</span>
                    </label>
                    <label class="scu-gallery-num-field">圆角
                        <input class="scu-input scu-input-num scu-gallery-jump" type="number" min="0" max="40" data-scu-role="gallery-radius">
                        <span>px</span>
                    </label>
                </div>
                <div class="scu-gallery-more-row">
                    <span class="scu-gallery-num-field">按钮</span>
                    ${showFavToggleHtml()}
                    ${galleryActionSelectHtml()}
                    ${deleteConfirmToggleHtml()}
                    ${downloadMetaToggleHtml()}
                </div>
                <div class="scu-gallery-more-row">
                    <button class="scu-btn scu-gallery-rebuild" data-scu-action="rebuild-index" title="把目录里未入索引的图补登记">${REBUILD_ICON}<span>重建索引</span></button>
                    <button class="scu-btn scu-gallery-cleanpng" data-scu-action="clean-png" title="清理原始 png 备份存档">${CLEAN_PNG_ICON}<span>清理PNG备份</span></button>
                    <button class="scu-btn scu-gallery-storage" data-scu-action="storage-usage" title="统计扩展本地存储占用">${STORAGE_ICON}<span>存储占用统计</span></button>
                </div>
            </div>
            <div class="scu-gallery-more scu-gallery-search"${filterOpen ? '' : ' style="display:none"'}>
                <div class="scu-gallery-filter-slot">
                    ${filterOpen || hasFilter ? filterBarHtml() : ''}
                </div>
            </div>
        </div>
    `;
}

/** 图库底部左右翻页大按钮（挂到网格下面，不占工具栏）。 */
export function galleryPagerHtml(): string {
    return `
        <div class="scu-gallery-pager">
            <button class="scu-btn scu-gallery-bigprev" data-scu-action="gallery-prev" title="上一页">
                <i class="fa-solid fa-chevron-left"></i><span>上一页</span>
            </button>
            <button class="scu-btn scu-gallery-bignext" data-scu-action="gallery-next" title="下一页">
                <span>下一页</span><i class="fa-solid fa-chevron-right"></i>
            </button>
        </div>
    `;
}

/** 把当前网格列数 / 网格间距 / 圆角写到容器的 CSS 变量上（网格会在翻页时重建，变量必须挂在不会重建的外层）。 */
function applyGridStyle(root: HTMLElement): void {
    root.style.setProperty('--scu-grid-cols', String(cols));
    root.style.setProperty('--scu-grid-gap', `${gridGap}px`);
    root.style.setProperty('--scu-thumb-radius', `${thumbRadius}px`);
}

/* ============ 供设置面板内嵌使用 ============ */

/** 设置面板里的图库页挂载点。 */
let inlineGrid: HTMLElement | null = null;

/** 已经绑定过事件委托的容器：容器不会随切页销毁，重复 bind 会让每个点击触发多次（更多开关被翻两次 = 点不动）。 */
let boundGalleryRoot: HTMLElement | null = null;

/** 当前挂载的图库页「只重渲染当前页」刷新函数；收藏变化时用它同步星标。 */
let favSyncRefresh: (() => void) | null = null;

/** 收藏在任意处变化时，重渲染图库当前页，星标状态跟着更新。 */
function onGalleryFavoritesChanged(): void {
    favSyncRefresh?.();
}
document.addEventListener(FAVORITES_CHANGED_EVENT, onGalleryFavoritesChanged);

/**
 * 图库增删时增量维护常驻缓存（allItems / 缩略图缓存），已挂载则重渲染当前页。
 * 数据未加载过时直接跳过：首次进图库会全量扫一次，届时自然包含最新内容。
 */
function onGalleryChanged(e: Event): void {
    if (!dataLoaded) {
        return;
    }
    const detail = (e as CustomEvent<GalleryChangedDetail>).detail;
    if (!detail) {
        return;
    }
    if (detail.type === 'add') {
        if (!allItems.some((it) => it.stamp === detail.stamp)) {
            allItems.push({
                stamp: detail.stamp,
                ext: detail.ext,
                prompt: '',
                user: detail.user,
                char: detail.char,
            });
            allItems.sort((a, b) => b.stamp - a.stamp);
            presentThumbs.add(detail.stamp);
        }
    } else if (detail.type === 'remove') {
        allItems = allItems.filter((it) => it.stamp !== detail.stamp);
        thumbUrlCache.delete(detail.stamp);
        presentThumbs.delete(detail.stamp);
        thumbTasks.delete(detail.stamp);
    }
    applyFilter();
    favSyncRefresh?.();
}
document.addEventListener(GALLERY_CHANGED_EVENT, onGalleryChanged);

/** 把图库挂到设置面板的容器里（不创建独立面板，含工具栏）。 */
export function mountGallery(container: HTMLElement): void {
    // 幂等：面板刷新可能反复调用 mountGallery。同一个容器已经挂好就别重建——
    // 重建会 innerHTML 清空 → 重新 loadItems → clearThumbCache，把还在显示的缩略图 url 撤掉导致泛白。
    if (inlineGrid === container && container.isConnected && container.querySelector('[data-scu-role="gallery-inline-grid"]')) {
        return;
    }
    inlineGrid = container;
    container.innerHTML = `${galleryToolbarHtml()}<div data-scu-role="gallery-inline-grid"></div>${galleryPagerHtml()}`;
    const grid = container.querySelector('[data-scu-role="gallery-inline-grid"]') as HTMLElement;
    applyGridStyle(container);
    const run = (force: boolean): void => {
        // 首次还没有数据：哪怕传 false 也先全量扫一次
        if (!force && !dataLoaded) {
            force = true;
        }
        void renderGrid(grid, force)
            .then(() => {
                updatePagerUi(container);
                // 首次扫盘后下拉选项才有内容，补刷一次筛选栏（仅当筛选栏还是空选项时）
                if (!force) {
                    return;
                }
                const hasOptions = !!container.querySelector('.scu-gallery-filter [data-scu-role="filter-user"] option[value]:not([value=""])');
                if (!hasOptions && allItems.length) {
                    rerenderFilterBar();
                }
            })
            .catch((err) => {
                console.error('[scu] 加载图库失败:', err);
                grid.innerHTML = '<div class="scu-empty">图库加载失败</div>';
            });
    };
    // 只重建筛选栏（下拉选项 / 清除按钮状态 / 高亮），不动网格
    const rerenderFilterBar = (): void => {
        const wrap = document.createElement('div');
        wrap.innerHTML = filterBarHtml().trim();
        const newBar = wrap.firstElementChild as HTMLElement | null;
        const oldBar = container.querySelector('.scu-gallery-filter-wrap') as HTMLElement | null;
        if (oldBar && newBar) {
            oldBar.replaceWith(newBar);
        } else if (!oldBar && newBar) {
            // 筛选栏还没展开：挂进占位槽并显示
            container.querySelector('.scu-gallery-filter-slot')?.appendChild(newBar);
        }
        // 高亮放大镜按钮 / 清除按钮状态
        const hasFilter = !!(filterUser || filterChar || filterDate || appliedKeyword);
        const btn = container.querySelector('.scu-gallery-filter-btn');
        if (btn) {
            btn.classList.toggle('scu-gallery-filter-active', filterOpen || hasFilter);
        }
        const clearBtn = container.querySelector<HTMLButtonElement>('.scu-gallery-filter-clear');
        if (clearBtn) {
            // 清除筛选只针对 user / char / 日期这行，搜索词不算
            clearBtn.disabled = !(filterUser || filterChar || filterDate);
        }
    };
    // 翻页/跳页/改每页张数/筛选：用缓存，不重扫盘
    const refreshPage = (): void => run(false);
    // 刷新按钮 / 删除后 / 首次挂载：重扫盘并清缓存
    const refreshAll = (): void => run(true);
    currentRefresh = refreshAll;
    favSyncRefresh = refreshPage;
    // 同一容器只绑一次，避免切页往返后同一个点击被处理多次
    if (boundGalleryRoot !== container) {
        boundGalleryRoot = container;
        bindGalleryActions(container, refreshPage, refreshAll, rerenderFilterBar);
    }
    // 数据缓存常驻：首次挂载扫一次，之后切回来直接用缓存（增删靠事件同步）
    run(false);
}

/** 离开图库页：只解绑 DOM 挂载状态，数据与缩略图缓存常驻（切回来不重扫）。 */
export function unmountGallery(): void {
    if (!inlineGrid) {
        return;
    }
    inlineGrid = null;
    currentRefresh = null;
    favSyncRefresh = null;
}

/** 刷新图库页。 */
export function refreshGallery(): void {
    currentRefresh?.();
}
