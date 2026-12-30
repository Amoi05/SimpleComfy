/**
 * 图片与图库的持久化存储。
 *
 * 用 TauriTavern 官方的 extension.store，底层是真实文件落盘：
 *   data_root/_tauritavern/extension-store/simplecomfy/blobs/images/<时间戳>.<ext>   图片本体
 *   data_root/_tauritavern/extension-store/simplecomfy/blobs/meta/<时间戳>.md        参数（md）
 *   data_root/_tauritavern/extension-store/simplecomfy/blobs/lorathumbs/<lora>.webp  lora 预览缩略图
 *   data_root/_tauritavern/extension-store/simplecomfy/blobs/loraimgs/<lora>_<url末段>  lora 大图缓存
 *   data_root/_tauritavern/extension-store/simplecomfy/kv/index/gallery.json         分组映射
 *
 * 分组映射以「正文提示词的哈希」为键，一个正文标记 = 一个分组：
 *   { "<hash>": { versions: [时间戳...], current: 索引, user, char } }
 * versions 里每一项都是一张图的生成时间戳（同时是文件名），升序。
 * current 是当前显示在 versions 里的下标。
 *
 * 图库以「扫 images 目录」为准（图没了就不显示）。
 * 把 simplecomfy/ 整个目录挪走即可迁移全部图片与参数。
 * 命名规则：namespace / table / key 只允许 [A-Za-z0-9_.-]。
 */

import { isLoraNodeClass, readLoraStack } from './workflow-params';

/** 一次生成产出的图片信息。 */
export interface GalleryEntry {
    /** 图片生成时间戳（毫秒），同时是文件名。 */
    stamp: number;
    /** 提示词（真正用于生成的那个，保留换行）。 */
    prompt: string;
    /** 宽。 */
    width: number;
    /** 高。 */
    height: number;
    /** 图片文件扩展名：png / webp。 */
    ext: string;
    /** 生成该图时用的工作流名。 */
    workflowName?: string;
    /** 模型名（条件允许时填）。 */
    model?: string;
    /** 采样器（如 "er_sde / simple"）。 */
    sampler?: string;
    /** 种子。 */
    seed?: string | number;
    /** lora 摘要（如 "wlop(0.4, 1); si_(wooupp)(0.6, 1);"）。 */
    lora?: string;
    /** 负面提示词。 */
    negative?: string;
    /** 正面提示词模板（StringFormat 节点的 f_string，如 "{a}"）。 */
    positive?: string;
    /** 生成时的用户名（写进 md frontmatter，供 Obsidian 检索）。 */
    user?: string;
    /** 生成时的角色名（写进 md frontmatter，供 Obsidian 检索）。 */
    char?: string;
}

/** 一个分组（正文里一个标记）的版本状态。 */
export interface SlotGroup {
    /** 各张图的生成时间戳，升序。 */
    versions: number[];
    /** 当前显示 versions 里的下标。 */
    current: number;
    /** 生成时的用户名（仅统计用，不参与核对）。 */
    user: string;
    /** 生成时的角色名（仅统计用，不参与核对）。 */
    char: string;
}

/** gallery.json 的内容：正文提示词哈希 → 分组状态。 */
export type GalleryMap = Record<string, SlotGroup>;

/** history.json 的内容：已不存在的图 stamp → 归属（只供日志统计）。 */
export type HistoryMap = Record<string, { user: string; char: string }>;

interface ExtensionStore {
    setBlob(o: { namespace: string; table?: string; key: string; data: Blob | ArrayBuffer | Uint8Array | string }): Promise<void>;
    getBlob(o: { namespace: string; table?: string; key: string }): Promise<Blob>;
    deleteBlob(o: { namespace: string; table?: string; key: string }): Promise<void>;
    listBlobKeys(o: { namespace: string; table?: string }): Promise<string[]>;
    listTables(o: { namespace: string }): Promise<string[]>;
    getJson(o: { namespace: string; table?: string; key: string }): Promise<unknown>;
    tryGetJson(o: { namespace: string; table?: string; key: string }): Promise<{ found: boolean; value?: unknown }>;
    setJson(o: { namespace: string; table?: string; key: string; value: unknown }): Promise<void>;
    deleteJson(o: { namespace: string; table?: string; key: string }): Promise<void>;
}

const NAMESPACE = 'simplecomfy';
const T_THUMBS = 'thumbs';
const T_LORA_THUMBS = 'lorathumbs';
const T_LORA_IMGS = 'loraimgs';
const T_INDEX = 'index';
const INDEX_KEY = 'gallery';
/** 图库关键词搜索索引（整表 kv，与 gallery 同表并列）：Record<stamp, SearchIndexEntry>。 */
const SEARCH_KEY = 'search';
/** 已不存在的图（已删/磁盘缺失）的历史墓碑：Record<stamp, {user, char}>，只供日志统计。 */
const HISTORY_KEY = 'history';

/**
 * 图片与参数 md 按「user×char」分表存放：table 名 = groupKey(user, char)。
 * 同名 user × 同名 char 天然落在同一张表（同一个物理目录）里。
 * table 名只允许 [A-Za-z0-9_.-]，所以用哈希，避免中文/空格/特殊字符被拒。
 */
export function groupKey(user: string, char: string): string {
    return promptHash(`${user}\u0000${char}`);
}

/**
 * stamp → 所属分组 table 的记忆（读图 / 删图时靠它定位物理目录）。
 * 由 registerImage 写入 + ensureStampIndex 从 gallery.json 重建，避免每次读图扫所有表。
 */
const stampTableCache = new Map<number, string>();
/** 是否已从 gallery.json 灌满 stampTableCache。 */
let stampIndexLoaded = false;

/**
 * 从 gallery.json 一次性重建 stamp → 分组 table 的反查表。
 * gallery.json 的分组里带 user/char，能反推出每张图该落在哪张表。
 * 只在首次读图/删图时跑一次；之后的 stamp 由 registerImage / saveImageBlob 直接补进缓存。
 */
export async function ensureStampIndex(): Promise<void> {
    if (stampIndexLoaded) {
        return;
    }
    stampIndexLoaded = true;
    try {
        const map = await loadGalleryMap();
        for (const group of Object.values(map)) {
            const table = groupKey(group.user ?? '', group.char ?? '');
            for (const stamp of group.versions ?? []) {
                if (typeof stamp === 'number') {
                    stampTableCache.set(stamp, table);
                }
            }
        }
    } catch (err) {
        console.warn('[scu] 重建 stamp 分组索引失败:', err);
    }
}

/** 拿到 extension.store；TT 未就绪时抛错。 */
async function getStore(): Promise<ExtensionStore> {
    const ready = (window as unknown as { __TAURITAVERN__?: { ready?: Promise<unknown> } }).__TAURITAVERN__?.ready;
    if (ready) {
        try {
            await ready;
        } catch {
            // ready 失败也继续尝试，store 可能仍可用
        }
    }
    const store = (window as unknown as { __TAURITAVERN__?: { api?: { extension?: { store?: ExtensionStore } } } })
        .__TAURITAVERN__?.api?.extension?.store;
    if (!store) {
        throw new Error('extension.store 不可用（不是 TauriTavern 环境？）');
    }
    return store;
}

/** 正文提示词的哈希（djb2 + 长度混合，纯同步，固定 16 进制）。 */
export function promptHash(prompt: string): string {
    let h1 = 5381;
    let h2 = 52711;
    for (let i = 0; i < prompt.length; i++) {
        const c = prompt.charCodeAt(i);
        h1 = (h1 * 33) ^ c;
        h2 = (h2 * 31) ^ c;
    }
    const a = (h1 >>> 0).toString(16).padStart(8, '0');
    const b = (h2 >>> 0).toString(16).padStart(8, '0');
    return `${a}${b}${prompt.length.toString(16)}`;
}

/** 生成一张图的文件名戳：毫秒时间戳，保证单调不重复。 */
let lastStamp = 0;
export function newStamp(): number {
    const now = Date.now();
    lastStamp = now > lastStamp ? now : lastStamp + 1;
    return lastStamp;
}

/** 解析某个 stamp 落在哪张分组 table：先查内存缓存，miss 时扫所有分组表兜底。 */
async function resolveStampTable(stamp: number): Promise<string | null> {
    await ensureStampIndex();
    const cached = stampTableCache.get(stamp);
    if (cached) {
        return cached;
    }
    // 兜底：遍历所有 table（排除固定表）找这个 stamp 的图
    try {
        const store = await getStore();
        const tables = await store.listTables({ namespace: NAMESPACE });
        for (const table of tables) {
            if (table === T_THUMBS || table === T_LORA_THUMBS || table === T_INDEX) {
                continue;
            }
            const keys = await store.listBlobKeys({ namespace: NAMESPACE, table });
            if (keys.some((k) => k === `${stamp}.png` || k === `${stamp}.webp`)) {
                stampTableCache.set(stamp, table);
                return table;
            }
        }
    } catch (err) {
        console.warn('[scu] 定位图片分组失败:', stamp, err);
    }
    return null;
}

/** 保存一张图片本体（写入 user×char 分组表）。 */
export async function saveImageBlob(stamp: number, ext: string, data: Blob, user: string, char: string): Promise<string> {
    const store = await getStore();
    const table = groupKey(user, char);
    const key = `${stamp}.${ext}`;
    await store.setBlob({ namespace: NAMESPACE, table, key, data });
    stampTableCache.set(stamp, table);
    return key;
}

/** 读取图片本体为 Blob（按 stamp 定位分组表）。 */
export async function loadImageBlob(stamp: number, ext: string): Promise<Blob> {
    const store = await getStore();
    const table = await resolveStampTable(stamp);
    if (!table) {
        throw new Error(`图片不存在：${stamp}.${ext}`);
    }
    try {
        return await store.getBlob({ namespace: NAMESPACE, table, key: `${stamp}.${ext}` });
    } catch (err) {
        if (ext === 'webp') {
            // 兜底：webp 缺失（如 png→webp 转换失败），读 png 转 webp 补存后再返回
            try {
                const png = await store.getBlob({ namespace: NAMESPACE, table, key: `${stamp}.png` });
                const webp = await toWebp(png);
                await store.setBlob({ namespace: NAMESPACE, table, key: `${stamp}.webp`, data: webp });
                return webp;
            } catch {
                // png 也没有，走失败归档
            }
        }
        // 读图失败说明磁盘上已无此图：把它从 gallery 归档到 history（日志仍可统计）
        void archiveStamp(stamp).catch((e) => console.warn('[scu] 归档缺失图片失败:', stamp, e));
        throw err;
    }
}

/** 读取缩略图 Blob；不存在抛错。 */
export async function loadThumbBlob(stamp: number): Promise<Blob> {
    const store = await getStore();
    return store.getBlob({ namespace: NAMESPACE, table: T_THUMBS, key: `${stamp}.jpg` });
}

/** 扫描 thumbs 目录，返回已存在的缩略图时间戳集合。 */
export async function listThumbKeys(): Promise<Set<number>> {
    const store = await getStore();
    const keys = await store.listBlobKeys({ namespace: NAMESPACE, table: T_THUMBS });
    const out = new Set<number>();
    for (const key of keys) {
        const m = /^(\d+)\.jpg$/i.exec(key);
        if (m) {
            out.add(Number(m[1]));
        }
    }
    return out;
}

/** 保存缩略图 Blob。 */
export async function saveThumbBlob(stamp: number, data: Blob): Promise<void> {
    const store = await getStore();
    await store.setBlob({ namespace: NAMESPACE, table: T_THUMBS, key: `${stamp}.jpg`, data });
}

/** 删除缩略图（原图删除时一起删，失败仅记日志）。 */
export async function deleteThumbBlob(stamp: number): Promise<void> {
    try {
        const store = await getStore();
        await store.deleteBlob({ namespace: NAMESPACE, table: T_THUMBS, key: `${stamp}.jpg` });
    } catch (err) {
        // 缩略图本就不存在时删除会报错，不当失败处理
        console.warn('[scu] 删除缩略图失败（可能本就不存在）:', stamp, err);
    }
}

/** 缩略图最大边宽（像素）。网格格子约 120px，按 2x 屏留余量。 */
const THUMB_MAX_W = 320;

/**
 * 把原图缩成小缩略图（jpeg）。失败返回 null（调用方退化为用原图）。
 * 长边不超过 THUMB_MAX_W，等比缩放。
 */
export async function makeThumbnail(blob: Blob): Promise<Blob | null> {
    try {
        const bitmap = await createImageBitmap(blob);
        const scale = Math.min(1, THUMB_MAX_W / Math.max(bitmap.width, bitmap.height));
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx2d = canvas.getContext('2d');
        if (!ctx2d) {
            bitmap.close();
            return null;
        }
        ctx2d.drawImage(bitmap, 0, 0, w, h);
        bitmap.close();
        const jpg = await new Promise<Blob | null>((resolve) => {
            canvas.toBlob((b) => resolve(b), 'image/jpeg', 0.82);
        });
        return jpg;
    } catch (err) {
        console.warn('[scu] 生成缩略图失败:', err);
        return null;
    }
}

/* ---------- lora 预览缩略图（按 lora 文件路径缓存一份，刷新 lora 列表时整目录清掉重下） ---------- */

/** lora 缩略图最大边宽（像素）。列表里只显示 34px，按 2x 屏留余量。 */
const LORA_THUMB_MAX = 96;

/** djb2 哈希（16 进制），用于给清洗后的 key 加短后缀避免撞名。 */
function shortHash(s: string): string {
    let h = 5381;
    for (let i = 0; i < s.length; i++) {
        h = (h * 33) ^ s.charCodeAt(i);
    }
    return (h >>> 0).toString(16).padStart(8, '0').slice(0, 6);
}

/**
 * 取 lora 文件名（去目录、去扩展名）作为缓存 key。
 * store 的 key 只允许 [A-Za-z0-9_.-]：中文、空格、括号一律洗掉，再拼一段原名的短哈希防撞名。
 */
function loraKey(lora: string): string {
    const base =
        String(lora ?? '')
            .replace(/\\/g, '/')
            .split('/')
            .pop()
            ?.replace(/\.safetensors$/i, '') ?? '';
    const clean = base.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[.]+/, '_');
    return `${clean}_${shortHash(base)}`;
}

/** 存一张 lora 预览缩略图（webp），同时记下它取自哪张原图 url（看大图时用它，避免缩略图/大图不一致）。 */
export async function saveLoraThumb(lora: string, data: Blob, sourceUrl?: string): Promise<void> {
    const key = loraKey(lora);
    if (!key) {
        return;
    }
    const store = await getStore();
    await store.setBlob({ namespace: NAMESPACE, table: T_LORA_THUMBS, key: `${key}.webp`, data });
    if (sourceUrl) {
        try {
            await store.setJson({ namespace: NAMESPACE, table: T_LORA_THUMBS, key: `${key}.src`, value: sourceUrl });
        } catch (err) {
            console.warn('[scu] 记录 lora 缩略图来源失败:', key, err);
        }
    }
}

/** 读 lora 预览缩略图 + 它对应的原图 url（旧缓存没有来源记录时 sourceUrl 为 null）。 */
export async function loadLoraThumbInfo(lora: string): Promise<{ blob: Blob; sourceUrl: string | null } | null> {
    const key = loraKey(lora);
    if (!key) {
        return null;
    }
    try {
        const store = await getStore();
        const blob = await store.getBlob({ namespace: NAMESPACE, table: T_LORA_THUMBS, key: `${key}.webp` });
        let sourceUrl: string | null = null;
        try {
            const r = await store.tryGetJson({ namespace: NAMESPACE, table: T_LORA_THUMBS, key: `${key}.src` });
            if (r.found && typeof r.value === 'string' && r.value) {
                sourceUrl = r.value;
            }
        } catch {
            // 来源记录缺失不影响缩略图本身
        }
        return { blob, sourceUrl };
    } catch {
        // 缓存没有是常态（首次），不当错误
        return null;
    }
}

/**
 * 按当前 lora 列表清理缩略图缓存：保留 keep 里列出的 key，删掉其余 key（含各自的 .src 来源记录）。
 * 用于重新拉取 lora 列表后——不再整表清空重下，只删那些已不在列表里的 lora 的封面。
 * 单个 key 删除失败不逐条刷屏，最后汇总记一条。
 */
export async function pruneLoraThumbs(keep: Set<string>): Promise<void> {
    let failed = 0;
    try {
        const store = await getStore();
        const keys = await store.listBlobKeys({ namespace: NAMESPACE, table: T_LORA_THUMBS });
        const keepStr = keep;
        for (const key of keys) {
            const base = key.replace(/\.webp$/i, '').replace(/\.src$/i, '');
            if (keepStr.has(base)) {
                continue;
            }
            try {
                await store.deleteBlob({ namespace: NAMESPACE, table: T_LORA_THUMBS, key });
            } catch {
                failed++;
            }
        }
        // 顺手清掉被保留 key 之外、残留的 .src 来源记录（避免与重新下发的缩略图错配）
        for (const key of keys) {
            if (!/\.webp$/i.test(key)) {
                continue;
            }
            const base = key.replace(/\.webp$/i, '');
            if (keepStr.has(base)) {
                continue;
            }
            try {
                await store.deleteJson({ namespace: NAMESPACE, table: T_LORA_THUMBS, key: `${base}.src` });
            } catch {
                // 来源记录可能不存在
            }
        }
    } catch (err) {
        console.warn('[scu] 清理 lora 缩略图失败:', err);
    }
    if (failed > 0) {
        console.warn(`[scu] 清理 lora 缩略图：${failed} 个 key 删除失败（可能本就不存在）`);
    }
}

/** 批量查哪些 lora 已有缩略图缓存（只列 key，不读正文，很快）。 */
export async function listLoraThumbKeys(): Promise<Set<string>> {
    const out = new Set<string>();
    try {
        const store = await getStore();
        const keys = await store.listBlobKeys({ namespace: NAMESPACE, table: T_LORA_THUMBS });
        for (const key of keys) {
            if (/\.webp$/i.test(key)) {
                out.add(key.replace(/\.webp$/i, ''));
            }
        }
    } catch (err) {
        console.warn('[scu] 列 lora 缩略图失败:', err);
    }
    return out;
}

/** 缩一点：长边不超过 maxEdge，等比缩放，统一重编码成 webp。失败返回 null。 */
async function shrinkBlob(blob: Blob, maxEdge: number, quality: number): Promise<Blob | null> {
    try {
        const bitmap = await createImageBitmap(blob);
        const scale = Math.min(1, maxEdge / Math.max(bitmap.width, bitmap.height));
        const w = Math.max(1, Math.round(bitmap.width * scale));
        const h = Math.max(1, Math.round(bitmap.height * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx2d = canvas.getContext('2d');
        if (!ctx2d) {
            bitmap.close();
            return null;
        }
        ctx2d.drawImage(bitmap, 0, 0, w, h);
        bitmap.close();
        const out = await new Promise<Blob | null>((resolve) => {
            canvas.toBlob((b) => resolve(b), 'image/webp', quality);
        });
        return out;
    } catch (err) {
        console.warn('[scu] 生成 lora 缩略图失败:', err);
        return null;
    }
}

/** 带超时的 fetch 取二进制（lora 预览图可能是外链 URL）。 */
async function fetchBlobWithTimeout(url: string, timeoutMs = 15000): Promise<Blob> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetch(url, { signal: controller.signal });
        if (!resp.ok) {
            throw new Error(`HTTP ${resp.status}`);
        }
        return await resp.blob();
    } finally {
        window.clearTimeout(timer);
    }
}

/** data: URI → Blob（自带 base64 预览图的 lora 用它，比走 fetch 稳）。 */
function dataUriToBlob(uri: string): Blob | null {
    const m = /^data:([^;,]+)?(;base64)?,(.*)$/s.exec(uri);
    if (!m) {
        return null;
    }
    try {
        const mime = m[1] || 'application/octet-stream';
        if (m[2]) {
            const bin = atob(m[3]);
            const bytes = new Uint8Array(bin.length);
            for (let i = 0; i < bin.length; i++) {
                bytes[i] = bin.charCodeAt(i);
            }
            return new Blob([bytes], { type: mime });
        }
        return new Blob([decodeURIComponent(m[3])], { type: mime });
    } catch {
        return null;
    }
}

/**
 * 把一张 lora 预览图取回来压成小 webp，存进 store。
 * 支持 http(s) 外链与 data: base64。失败只记日志，返回 null。
 */
export async function cacheLoraThumbFromUrl(lora: string, url: string): Promise<Blob | null> {
    try {
        const raw = /^data:/i.test(url) ? dataUriToBlob(url) : await fetchBlobWithTimeout(url);
        if (!raw) {
            return null;
        }
        const small = (await shrinkBlob(raw, LORA_THUMB_MAX, 0.82)) ?? raw;
        await saveLoraThumb(lora, small, url);
        return small;
    } catch (err) {
        console.warn('[scu] 缓存 lora 缩略图失败:', lora, err);
        return null;
    }
}

/* ---------- lora 大图缓存（按 lora + 原图 URL 末段缓存，刷新 lora 列表时清掉过期的） ---------- */

/** lora 大图缓存 key：lora 名（洗白 + 短哈希）+ civitai URL 末段（如 xxxx.jpg）。 */
export function loraImageKey(lora: string, url: string): string {
    const path = String(url ?? '').split(/[?#]/)[0].replace(/\/+$/, '');
    let seg = path.split('/').pop() ?? '';
    try {
        seg = decodeURIComponent(seg);
    } catch {
        // 非法编码保留原样
    }
    const safe = seg.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[.]+/, '_').slice(-80) || 'img';
    return `${loraKey(lora)}_${safe}`;
}

/** 读 lora 大图缓存；没有返回 null。 */
export async function loadLoraImage(lora: string, url: string): Promise<Blob | null> {
    const key = loraImageKey(lora, url);
    try {
        const store = await getStore();
        return await store.getBlob({ namespace: NAMESPACE, table: T_LORA_IMGS, key });
    } catch {
        return null;
    }
}

/** 存一张 lora 大图缓存。 */
export async function saveLoraImage(lora: string, url: string, data: Blob): Promise<void> {
    const key = loraImageKey(lora, url);
    const store = await getStore();
    await store.setBlob({ namespace: NAMESPACE, table: T_LORA_IMGS, key, data });
}

/** 从 http(s) 地址拉取 lora 大图并存缓存；失败只记日志返回 null。 */
export async function cacheLoraImageFromUrl(lora: string, url: string): Promise<Blob | null> {
    if (!/^https?:\/\//i.test(url)) {
        return null;
    }
    try {
        const blob = await fetchBlobWithTimeout(url, 20000);
        if (!blob.size) {
            return null;
        }
        await saveLoraImage(lora, url, blob);
        return blob;
    } catch (err) {
        console.warn('[scu] 缓存 lora 大图失败:', lora, err);
        return null;
    }
}

/** 按当前 lora 列表清理大图缓存：保留 keep 里的 key，删掉其余。 */
export async function pruneLoraImages(keep: Set<string>): Promise<void> {
    let failed = 0;
    try {
        const store = await getStore();
        const keys = await store.listBlobKeys({ namespace: NAMESPACE, table: T_LORA_IMGS });
        for (const key of keys) {
            if (keep.has(key)) {
                continue;
            }
            try {
                await store.deleteBlob({ namespace: NAMESPACE, table: T_LORA_IMGS, key });
            } catch {
                failed++;
            }
        }
    } catch (err) {
        console.warn('[scu] 清理 lora 大图缓存失败:', err);
    }
    if (failed > 0) {
        console.warn(`[scu] 清理 lora 大图缓存：${failed} 个 key 删除失败（可能本就不存在）`);
    }
}

/** 某张表下是否存在指定 key（避免对不存在的文件调 deleteBlob 触发后端 Not found 报错）。 */
async function tableHasKey(table: string, key: string): Promise<boolean> {
    try {
        const store = await getStore();
        const keys = await store.listBlobKeys({ namespace: NAMESPACE, table });
        return keys.includes(key);
    } catch (err) {
        console.warn('[scu] 列出表内容失败:', table, err);
        return false;
    }
}

/** 删除某张表下指定 key 的 blob（失败仅记日志）。 */
export async function deleteBlobKey(table: string, key: string): Promise<void> {
    try {
        const store = await getStore();
        await store.deleteBlob({ namespace: NAMESPACE, table, key });
    } catch (err) {
        console.warn('[scu] 删除文件失败（可能本就不存在）:', table, key, err);
    }
}

/** 删掉某张表里「无 webp/png 图片」的残留 md（图已不在时调用）。 */
async function deleteOrphanMetaMdInTable(table: string, stamp: number): Promise<void> {
    try {
        const store = await getStore();
        const keys = await store.listBlobKeys({ namespace: NAMESPACE, table });
        if (keys.includes(`${stamp}.webp`) || keys.includes(`${stamp}.png`)) {
            return;
        }
        if (keys.includes(`${stamp}.md`)) {
            await store.deleteBlob({ namespace: NAMESPACE, table, key: `${stamp}.md` });
        }
    } catch (err) {
        console.warn('[scu] 删除无图 md 失败:', stamp, err);
    }
}

/** 删除图片本体（按 stamp 定位分组表）；文件不存在就跳过，不触发后端报错。 */
export async function deleteImageBlob(stamp: number, ext: string): Promise<void> {
    const table = await resolveStampTable(stamp);
    if (!table) {
        return;
    }
    const key = `${stamp}.${ext}`;
    if (!(await tableHasKey(table, key))) {
        return;
    }
    const store = await getStore();
    await store.deleteBlob({ namespace: NAMESPACE, table, key });
}

/** 该 stamp 目录下是否有原始 png 备份（下载时优先下 png 用）。 */
export async function stampHasPng(stamp: number): Promise<boolean> {
    const table = await resolveStampTable(stamp);
    if (!table) {
        return false;
    }
    return tableHasKey(table, `${stamp}.png`);
}

/** 删除参数 md（按 stamp 定位分组表）。 */
export async function deleteMetaMd(stamp: number): Promise<void> {
    const store = await getStore();
    try {
        const table = await resolveStampTable(stamp);
        if (!table) {
            return;
        }
        await store.deleteBlob({ namespace: NAMESPACE, table, key: `${stamp}.md` });
    } catch (err) {
        // md 本来就不存在时删除会报错，不当失败处理
        console.warn('[scu] 删除参数 md 失败（可能本就不存在）:', stamp, err);
    }
}

/**
 * 彻底删除一张图：图片本体 + 参数 md + 分组映射里的引用。
 * 分组里删空了就把这个分组整个摘掉。
 */
export async function removeImageRecord(stamp: number, ext: string): Promise<void> {
    // 存 png 模式下同一 stamp 有 webp + png 两份，删除时都要清（ext 只是给个参考）。
    // 文件本来不存在（如只有 webp+md、没有 png）时删除会抛错，一律吞掉当正常跳过。
    await deleteImageBlob(stamp, ext).catch(() => undefined);
    if (ext !== 'webp') {
        await deleteImageBlob(stamp, 'webp').catch(() => undefined);
    }
    if (ext !== 'png') {
        await deleteImageBlob(stamp, 'png').catch(() => undefined);
    }
    await deleteMetaMd(stamp);
    await deleteThumbBlob(stamp);
    await deleteSearchEntry(stamp);
    await archiveStamp(stamp);
    document.dispatchEvent(
        new CustomEvent<GalleryChangedDetail>(GALLERY_CHANGED_EVENT, {
            detail: { type: 'remove', stamp },
        }),
    );
}

/** 保存参数 md（与图片同属 user×char 分组表）。 */
export async function saveMetaMd(stamp: number, md: string, user: string, char: string): Promise<void> {
    const store = await getStore();
    const table = groupKey(user, char);
    await store.setBlob({
        namespace: NAMESPACE,
        table,
        key: `${stamp}.md`,
        data: new Blob([md], { type: 'text/markdown' }),
    });
    stampTableCache.set(stamp, table);
    // 生成新图时顺手写搜索索引（零额外扫描；解析失败也不影响存图）
    await saveSearchEntry(stamp, buildSearchEntry(md));
}

/** 读取参数 md 原文；不存在或失败返回 null。 */
export async function loadMetaMd(stamp: number): Promise<string | null> {
    try {
        const store = await getStore();
        const table = await resolveStampTable(stamp);
        if (!table) {
            return null;
        }
        const blob = await store.getBlob({ namespace: NAMESPACE, table, key: `${stamp}.md` });
        return await blob.text();
    } catch (err) {
        console.warn('[scu] 读取参数 md 失败:', stamp, err);
        return null;
    }
}

/** 搜索索引里单个字段的纯文本（可空）。 */
export interface SearchIndexEntry {
    /** 正文 + 正面提示词关键词。 */
    prompt: string;
    /** 负面提示词。 */
    negative: string;
    /** 模型名。 */
    model: string;
    /** lora 文件名（相对路径）。 */
    lora: string;
}

/**
 * 把文本里所有空白压成一个空格并转小写，便于子串匹配。
 * 空字段返回空串。
 */
function normSearchText(s: string | undefined | null): string {
    return (s ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

/**
 * 由 md 原文生成搜索索引条目（供生成时 / 重建索引时写）。
 * 解析模型/负面/lora 用 parseMdMeta；prompt 取正文 + 正面（都可能为空）。
 */
export function buildSearchEntry(md: string): SearchIndexEntry {
    const meta = parseMdMeta(md);
    return {
        prompt: normSearchText(`${meta.prompt ?? ''} ${meta.positive ?? ''}`),
        negative: normSearchText(meta.negative),
        model: normSearchText(meta.model),
        lora: normSearchText(meta.lora),
    };
}

/**
 * 归一化一条搜索索引记录（读旧数据或缺字段时兜底成 SearchIndexEntry 形状）。
 */
function normalizeSearchEntry(v: unknown): SearchIndexEntry | null {
    if (!v || typeof v !== 'object') {
        return null;
    }
    const o = v as Record<string, unknown>;
    return {
        prompt: typeof o.prompt === 'string' ? o.prompt : '',
        negative: typeof o.negative === 'string' ? o.negative : '',
        model: typeof o.model === 'string' ? o.model : '',
        lora: typeof o.lora === 'string' ? o.lora : '',
    };
}

/** 搜索索引整表（stamp → 条目），存 index 表的 kv；读出来后缓存在内存里。 */
type SearchIndexMap = Record<number, SearchIndexEntry>;

/** 内存缓存：首次 load 后复用，写/删时同步更新，避免重复读整表。 */
let searchIndexCache: Map<number, SearchIndexEntry> | null = null;

/** 读整张搜索索引（kv 一条）+ 归一化。没有返回空 Map。 */
async function fetchSearchIndexMap(): Promise<Map<number, SearchIndexEntry>> {
    const out = new Map<number, SearchIndexEntry>();
    try {
        const store = await getStore();
        const res = await store.tryGetJson({ namespace: NAMESPACE, table: T_INDEX, key: SEARCH_KEY });
        if (!res.found || !res.value || typeof res.value !== 'object' || Array.isArray(res.value)) {
            return out;
        }
        for (const [k, v] of Object.entries(res.value as Record<string, unknown>)) {
            const stamp = Number(k);
            if (!Number.isFinite(stamp)) {
                continue;
            }
            const entry = normalizeSearchEntry(v);
            if (entry) {
                out.set(stamp, entry);
            }
        }
    } catch (err) {
        console.warn('[scu] 读取搜索索引失败:', err);
    }
    return out;
}

/** 把内存里的整张搜索索引写回 kv（失败只记日志）。 */
async function persistSearchIndexMap(map: Map<number, SearchIndexEntry>): Promise<void> {
    try {
        const store = await getStore();
        const obj: SearchIndexMap = {};
        for (const [stamp, entry] of map) {
            obj[stamp] = entry;
        }
        await store.setJson({ namespace: NAMESPACE, table: T_INDEX, key: SEARCH_KEY, value: obj });
    } catch (err) {
        console.warn('[scu] 写入搜索索引失败:', err);
    }
}

/**
 * 全量读取搜索索引到内存：stamp → SearchIndexEntry。
 * 首次读 kw 整表并缓存；之后直接返回缓存。没有返回空 Map。
 */
export async function loadSearchIndex(): Promise<Map<number, SearchIndexEntry>> {
    if (searchIndexCache) {
        return searchIndexCache;
    }
    searchIndexCache = await fetchSearchIndexMap();
    return searchIndexCache;
}

/**
 * 写一条搜索索引（读改写整表并同步内存缓存）。失败只记日志。
 * 首次调用时若缓存还没建立，直接整表读一次后再改。
 */
export async function saveSearchEntry(stamp: number, entry: SearchIndexEntry): Promise<void> {
    const map = searchIndexCache ?? (await loadSearchIndex());
    map.set(stamp, entry);
    await persistSearchIndexMap(map);
}

/** 删除一条搜索索引（删图时调用）。失败忽略。 */
export async function deleteSearchEntry(stamp: number): Promise<void> {
    const map = searchIndexCache ?? (await loadSearchIndex());
    if (!map.delete(stamp)) {
        return;
    }
    await persistSearchIndexMap(map);
}

/** 整表覆盖写搜索索引（重建索引最后一次性写回用，并同步内存缓存）。 */
export async function saveSearchIndexMap(map: Map<number, SearchIndexEntry>): Promise<void> {
    searchIndexCache = map;
    await persistSearchIndexMap(map);
}

/**
 * 从 md 文本里取出提示词。
 * 新格式：正文（frontmatter 之后、![[...]] 之前）就是提示词。
 * 兼容旧格式：## 提示词 下的代码块。
 */
export function parseMdPrompt(md: string): string | null {
    // 旧格式优先：## 提示词 下的代码块最明确，命中就不会误吞参数块
    const legacy = /##\s*提示词\s*\r?\n+```[^\n]*\r?\n([\s\S]*?)\r?\n```/.exec(md);
    if (legacy) {
        return legacy[1].trim();
    }
    // 新格式：去掉 frontmatter，再去掉末尾的 ![[...]] 嵌入
    let body = md;
    const fm = /^---\r?\n[\s\S]*?\r?\n---\r?\n?/.exec(body);
    if (fm) {
        body = body.slice(fm[0].length);
    }
    body = body.replace(/!\[\[[^\]]*\]\]\s*$/g, '');
    body = body.replace(/^\s*\n/, '').replace(/\s+$/, '');
    return body || null;
}

/** 从 md 里解析出的完整参数信息（全屏看图挂载提示词用）。 */
export interface MdMeta {
    model?: string;
    sampler?: string;
    seed?: string;
    lora?: string;
    positive?: string;
    negative?: string;
    /** 正文里的正面提示词（实际用于生成的那段）。 */
    prompt?: string;
    /** 生成时的用户名。 */
    user?: string;
    /** 生成时的角色名。 */
    char?: string;
}

/**
 * 从 md 文本解析出结构化参数：frontmatter 里的 model / Sampler / seed / LoRA / 🟢positive / 🔴negative，
 * 加上正文正面提示词。字段缺失就留空，不抛错。
 */
export function parseMdMeta(md: string): MdMeta {
    const out: MdMeta = { prompt: parseMdPrompt(md) ?? undefined };
    const fmMatch = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(md);
    if (!fmMatch) {
        return out;
    }
    const fm = fmMatch[1];
    const lines = fm.split(/\r?\n/);
    let i = 0;
    while (i < lines.length) {
        const line = lines[i];
        const m = /^([^:\s][^:]*):\s*(.*)$/.exec(line);
        if (!m) {
            i++;
            continue;
        }
        const key = m[1].trim();
        const rest = m[2];
        // 多行 literal 块（|-, |-）：收集后续缩进行
        if (/^[|>][-+]?$/.test(rest.trim())) {
            const block: string[] = [];
            i++;
            while (i < lines.length && /^\s+/.test(lines[i])) {
                block.push(lines[i].replace(/^\s{2}/, ''));
                i++;
            }
            const value = block.join('\n').trim();
            if (/positive/i.test(key)) {
                out.positive = value;
            } else if (/negative/i.test(key)) {
                out.negative = value;
            }
            continue;
        }
        let value = rest.trim();
        // 去掉 YAML 单引号包裹
        if (/^'.*'$/.test(value)) {
            value = value.slice(1, -1).replace(/''/g, "'");
        }
        if (/^model$/i.test(key)) {
            out.model = value;
        } else if (/^sampler$/i.test(key)) {
            // Sampler 可能是单行或多行列表：只有这里是单行值时才用；列表在下面跳过
            if (value) {
                out.sampler = value;
            }
        } else if (/^seed$/i.test(key)) {
            out.seed = value;
        } else if (/^lora$/i.test(key)) {
            out.lora = value;
        } else if (/positive/i.test(key)) {
            out.positive = value;
        } else if (/negative/i.test(key)) {
            out.negative = value;
        } else if (/^user$/i.test(key)) {
            out.user = value;
        } else if (/^char$/i.test(key)) {
            out.char = value;
        }
        // 处理 Sampler 的列表项（- xxx / - yyy）
        if (/^sampler$/i.test(key) && !value) {
            const items: string[] = [];
            let j = i + 1;
            while (j < lines.length && /^\s*-\s+/.test(lines[j])) {
                items.push(lines[j].replace(/^\s*-\s+/, '').trim());
                j++;
            }
            if (items.length) {
                out.sampler = items.join(' / ');
                i = j;
                continue;
            }
        }
        i++;
    }
    return out;
}

/**
 * 扫描所有分组表，返回「真正存在的图 → 扩展名」（图是唯一事实来源）。
 * 同一 stamp 同时有 png 和 webp 时优先 webp（webp 是加载用的，png 只是备份存档）。
 */
export async function scanImages(): Promise<Map<number, string>> {
    const store = await getStore();
    const out = new Map<number, string>();
    let tables: string[];
    try {
        tables = await store.listTables({ namespace: NAMESPACE });
    } catch (err) {
        console.warn('[scu] 列出分组表失败:', err);
        return out;
    }
    for (const table of tables) {
        if (table === T_THUMBS || table === T_LORA_THUMBS || table === T_INDEX) {
            continue;
        }
        let keys: string[];
        try {
            keys = await store.listBlobKeys({ namespace: NAMESPACE, table });
        } catch (err) {
            console.warn('[scu] 列出分组表内容失败:', table, err);
            continue;
        }
        for (const key of keys) {
            // 只认真正的图片扩展名：md 也在同一张表里，不能把它当成图片扩展名
            const m = /^(\d+)\.(png|webp)$/i.exec(key);
            if (!m) {
                continue;
            }
            const stamp = Number(m[1]);
            const ext = m[2].toLowerCase();
            const prev = out.get(stamp);
            // 已有 webp 就不再被 png 覆盖；同扩展名保留一份即可
            if (prev === 'webp') {
                continue;
            }
            out.set(stamp, ext);
            stampTableCache.set(stamp, table);
        }
    }
    return out;
}

/** 记录某个 stamp 所在的分组表（供外部扫描时补缓存，避免后续重复反查）。 */
export function cacheStampTable(stamp: number, table: string): void {
    stampTableCache.set(stamp, table);
}

/**
 * 列出所有「分组表」（即按 user×char 分表的目录名），跳过固定表。
 * 供重建索引扫描已存在但未入索引的图用。
 */
export async function listGroupTables(): Promise<string[]> {
    const store = await getStore();
    const tables = await store.listTables({ namespace: NAMESPACE });
    return tables.filter(
        (t) => t !== T_THUMBS && t !== T_LORA_THUMBS && t !== T_INDEX && t !== 'main',
    );
}

/** 列出某张表下的所有 blob key。 */
export async function listTableKeys(table: string): Promise<string[]> {
    const store = await getStore();
    return store.listBlobKeys({ namespace: NAMESPACE, table });
}

/* ---------- png 备份清理 ---------- */

/** 一份 png 备份的位置：stamp（毫秒时间戳 = 文件名）+ 所属分组表。 */
export interface PngBackup {
    stamp: number;
    table: string;
}

/**
 * 扫描所有分组表，收集原始 png 备份（`<stamp>.png`）。
 * stamp 即生成时间戳，可直接用来判断新旧（越旧越小）。
 */
export async function scanPngBackups(): Promise<PngBackup[]> {
    const out: PngBackup[] = [];
    let tables: string[];
    try {
        tables = await listGroupTables();
    } catch (err) {
        console.warn('[scu] 扫描 png 备份失败（列分组表）:', err);
        return out;
    }
    const store = await getStore();
    for (const table of tables) {
        let keys: string[];
        try {
            keys = await store.listBlobKeys({ namespace: NAMESPACE, table });
        } catch (err) {
            console.warn('[scu] 扫描 png 备份失败（列表内容）:', table, err);
            continue;
        }
        for (const key of keys) {
            const m = /^(\d+)\.png$/i.exec(key);
            if (m) {
                out.push({ stamp: Number(m[1]), table });
            }
        }
    }
    return out;
}

/** 扩展本地存储占用分类统计。 */
export interface StorageUsage {
    webp: { count: number; bytes: number };
    png: { count: number; bytes: number };
    md: { count: number; bytes: number };
    thumbs: { count: number; bytes: number };
    loraThumbs: { count: number; bytes: number };
    loraImgs: { count: number; bytes: number };
    other: { count: number; bytes: number };
    total: { count: number; bytes: number };
}

/**
 * 统计扩展本地存储占用（按分类汇总字节数）。
 * store 没有 stat 接口，只能逐个 getBlob 取 blob.size；用有限并发跑，避免串行太慢。
 */
export async function measureStorageUsage(
    onProgress?: (done: number, total: number) => void,
): Promise<StorageUsage> {
    const store = await getStore();
    const usage: StorageUsage = {
        webp: { count: 0, bytes: 0 },
        png: { count: 0, bytes: 0 },
        md: { count: 0, bytes: 0 },
        thumbs: { count: 0, bytes: 0 },
        loraThumbs: { count: 0, bytes: 0 },
        loraImgs: { count: 0, bytes: 0 },
        other: { count: 0, bytes: 0 },
        total: { count: 0, bytes: 0 },
    };
    type Bucket = Exclude<keyof StorageUsage, 'total'>;
    const jobs: Array<{ table: string; key: string; bucket: Bucket }> = [];
    let tables: string[];
    try {
        tables = await store.listTables({ namespace: NAMESPACE });
    } catch (err) {
        console.warn('[scu] 列出存储表失败:', err);
        return usage;
    }
    for (const table of tables) {
        if (table === T_INDEX) {
            continue;
        }
        let keys: string[];
        try {
            keys = await store.listBlobKeys({ namespace: NAMESPACE, table });
        } catch (err) {
            console.warn('[scu] 列出表内容失败:', table, err);
            continue;
        }
        for (const key of keys) {
            let bucket: Bucket;
            if (table === T_THUMBS) {
                bucket = 'thumbs';
            } else if (table === T_LORA_THUMBS) {
                bucket = 'loraThumbs';
            } else if (table === T_LORA_IMGS) {
                bucket = 'loraImgs';
            } else if (/\.webp$/i.test(key)) {
                bucket = 'webp';
            } else if (/\.png$/i.test(key)) {
                bucket = 'png';
            } else if (/\.md$/i.test(key)) {
                bucket = 'md';
            } else {
                bucket = 'other';
            }
            jobs.push({ table, key, bucket });
        }
    }

    const total = jobs.length;
    let done = 0;
    let next = 0;
    const worker = async (): Promise<void> => {
        while (next < total) {
            const job = jobs[next++];
            try {
                const blob = await store.getBlob({ namespace: NAMESPACE, table: job.table, key: job.key });
                const bucket = usage[job.bucket];
                bucket.count++;
                bucket.bytes += blob.size;
                usage.total.count++;
                usage.total.bytes += blob.size;
            } catch (err) {
                console.warn('[scu] 读取文件大小失败:', job.table, job.key, err);
            }
            done++;
            if (done % 20 === 0 || done === total) {
                onProgress?.(done, total);
            }
        }
    };
    await Promise.all(Array.from({ length: Math.min(8, total) }, () => worker()));
    return usage;
}

/**
 * 统计 png 备份数量与总占用字节数（逐个读 blob 取 size）。
 * 读 blob 拿 size 有点耗时（原图可能几十 MB），但这是没有 stat 接口时的唯一办法。
 */
export async function measurePngBackups(): Promise<{ count: number; bytes: number; items: PngBackup[] }> {
    const items = await scanPngBackups();
    const store = await getStore();
    let bytes = 0;
    for (const it of items) {
        try {
            const blob = await store.getBlob({ namespace: NAMESPACE, table: it.table, key: `${it.stamp}.png` });
            bytes += blob.size;
        } catch (err) {
            // 读不到就当 0 字节，不影响其它张的统计
            console.warn('[scu] 读取 png 备份大小失败:', it.stamp, err);
        }
    }
    return { count: items.length, bytes, items };
}

/**
 * 批量删除 png 备份（只删 `.png`，webp / md 一律不动）。
 * 失败只记日志，返回实际删除数量。
 */
export async function deletePngBackups(items: PngBackup[]): Promise<number> {
    const store = await getStore();
    let deleted = 0;
    for (const it of items) {
        try {
            await store.deleteBlob({ namespace: NAMESPACE, table: it.table, key: `${it.stamp}.png` });
            deleted++;
        } catch (err) {
            console.warn('[scu] 删除 png 备份失败:', it.stamp, err);
        }
    }
    return deleted;
}

/** 按 table + key 读取 blob 文本（md 用）；失败返回 null。 */
export async function readBlobText(table: string, key: string): Promise<string | null> {
    try {
        const store = await getStore();
        const blob = await store.getBlob({ namespace: NAMESPACE, table, key });
        return await blob.text();
    } catch (err) {
        console.warn('[scu] 读取文件失败:', table, key, err);
        return null;
    }
}

/** 收藏列表的 store key（index 表下，与 gallery.json 同级）。 */
const FAVORITES_KEY = 'favorites';

/** 收藏变化事件名（document 上广播，三处 UI 各自监听同步）。 */
export const FAVORITES_CHANGED_EVENT = 'scu-favorites-changed';

/** 图库增删事件名（document 上广播，图库缓存据此增量更新）。 */
export const GALLERY_CHANGED_EVENT = 'scu-gallery-changed';

/** 图库变化事件 detail：单张新增 / 删除。 */
export type GalleryChangedDetail =
    | { type: 'add'; stamp: number; user: string; char: string; ext: string }
    | { type: 'remove'; stamp: number };

/** 读取收藏夹（stamp 数组）；没有或异常返回空数组。 */
export async function loadFavorites(): Promise<number[]> {
    try {
        const store = await getStore();
        const res = await store.tryGetJson({ namespace: NAMESPACE, table: T_INDEX, key: FAVORITES_KEY });
        if (!res.found || !Array.isArray(res.value)) {
            return [];
        }
        return res.value.filter((v): v is number => typeof v === 'number' && Number.isFinite(v));
    } catch (err) {
        console.warn('[scu] 读取收藏夹失败:', err);
        return [];
    }
}

/** 保存收藏夹（stamp 数组）。 */
export async function saveFavorites(list: number[]): Promise<void> {
    const store = await getStore();
    await store.setJson({ namespace: NAMESPACE, table: T_INDEX, key: FAVORITES_KEY, value: list });
}

/** 收藏夹内存缓存（stamp 集合）；三处共用同一份状态。 */
const favoriteSet = new Set<number>();
/** 收藏夹是否已从 store 载入过。 */
let favoritesLoaded = false;

/** 从 store 载入收藏夹到内存缓存（幂等，只载一次）。 */
export async function ensureFavoritesLoaded(): Promise<void> {
    if (favoritesLoaded) {
        return;
    }
    favoritesLoaded = true;
    const list = await loadFavorites();
    favoriteSet.clear();
    for (const s of list) {
        favoriteSet.add(s);
    }
}

/** 某张图是否已收藏（同步读内存缓存）。 */
export function isFavorite(stamp: number): boolean {
    return favoriteSet.has(stamp);
}

/** 收藏夹全部 stamp（同步读内存缓存，拷贝一份）。 */
export function getFavoriteStamps(): number[] {
    return [...favoriteSet];
}

/**
 * 切换某张图的收藏状态：已收藏→取消，未收藏→收藏；改动立即写回 store。
 * 返回切换后的状态（true=已收藏）。
 */
export async function toggleFavorite(stamp: number): Promise<boolean> {
    await ensureFavoritesLoaded();
    let next: boolean;
    if (favoriteSet.has(stamp)) {
        favoriteSet.delete(stamp);
        next = false;
    } else {
        favoriteSet.add(stamp);
        next = true;
    }
    void saveFavorites([...favoriteSet]).catch((err) => console.warn('[scu] 保存收藏夹失败:', err));
    document.dispatchEvent(new CustomEvent(FAVORITES_CHANGED_EVENT));
    return next;
}

/** 读取分组映射；没有返回空对象。 */
export async function loadGalleryMap(): Promise<GalleryMap> {
    try {
        const store = await getStore();
        const res = await store.tryGetJson({ namespace: NAMESPACE, table: T_INDEX, key: INDEX_KEY });
        if (!res.found || !res.value || typeof res.value !== 'object' || Array.isArray(res.value)) {
            return {};
        }
        return res.value as GalleryMap;
    } catch (err) {
        console.warn('[scu] 读取图库映射失败:', err);
        return {};
    }
}

/** 覆盖写分组映射。 */
export async function saveGalleryMap(map: GalleryMap): Promise<void> {
    const store = await getStore();
    await store.setJson({ namespace: NAMESPACE, table: T_INDEX, key: INDEX_KEY, value: map });
}

/** 读取历史墓碑（已不存在的图）；没有返回空对象。 */
export async function loadHistory(): Promise<HistoryMap> {
    try {
        const store = await getStore();
        const res = await store.tryGetJson({ namespace: NAMESPACE, table: T_INDEX, key: HISTORY_KEY });
        if (!res.found || !res.value || typeof res.value !== 'object' || Array.isArray(res.value)) {
            return {};
        }
        return res.value as HistoryMap;
    } catch (err) {
        console.warn('[scu] 读取历史墓碑失败:', err);
        return {};
    }
}

/** 覆盖写历史墓碑。 */
export async function saveHistory(history: HistoryMap): Promise<void> {
    const store = await getStore();
    await store.setJson({ namespace: NAMESPACE, table: T_INDEX, key: HISTORY_KEY, value: history });
}

/**
 * 把 gallery 里某个 stamp 移到 history（归档已不存在的图）。
 * 幂等：stamp 已不在 gallery 就跳过，不重复写 history。
 */
export async function archiveStamp(stamp: number): Promise<void> {
    const map = await loadGalleryMap();
    let owner: { user: string; char: string } | null = null;
    for (const [hash, group] of Object.entries(map)) {
        if (!group?.versions?.includes(stamp)) {
            continue;
        }
        owner = { user: group.user ?? '', char: group.char ?? '' };
        const versions = group.versions.filter((v) => v !== stamp);
        if (versions.length) {
            const current = Math.min(group.current, versions.length - 1);
            map[hash] = { ...group, versions, current };
        } else {
            delete map[hash];
        }
    }
    if (!owner) {
        return;
    }
    await saveGalleryMap(map);
    const history = await loadHistory();
    history[String(stamp)] = owner;
    await saveHistory(history);
    // 图已不在：顺手删掉没有 png/webp 对应的残留 md
    const table = stampTableCache.get(stamp) ?? groupKey(owner.user, owner.char);
    await deleteOrphanMetaMdInTable(table, stamp);
}

/** 遍历 gallery 所有分组的 versions，得到 stamp → 归属（只含当前存在的图）。 */
export async function loadStampOwnerMap(): Promise<Map<number, { user: string; char: string }>> {
    const map = await loadGalleryMap();
    const out = new Map<number, { user: string; char: string }>();
    for (const group of Object.values(map)) {
        for (const stamp of group.versions ?? []) {
            if (typeof stamp === 'number') {
                out.set(stamp, { user: group.user ?? '', char: group.char ?? '' });
            }
        }
    }
    return out;
}

/** lora 列表缓存（全局一份，不分工作流）。 */
const LORA_CACHE_KEY = 'lora_list';

/** 工作流定义的 key（整包存在 index 表里）。 */
const WORKFLOWS_KEY = 'workflows';

/**
 * 读取所有工作流定义；没有返回 null（null 用于区分「kv 里还没有」和「空数组」）。
 * 结构不合法时也返回 null，交给调用方决定是否迁移/兜底。
 */
export async function loadWorkflows(): Promise<unknown[] | null> {
    try {
        const store = await getStore();
        const res = await store.tryGetJson({ namespace: NAMESPACE, table: T_INDEX, key: WORKFLOWS_KEY });
        if (!res.found || !Array.isArray(res.value)) {
            return null;
        }
        return res.value;
    } catch (err) {
        console.warn('[scu] 读取工作流失败:', err);
        return null;
    }
}

/** 覆盖写所有工作流定义。 */
export async function saveWorkflows(list: unknown[]): Promise<void> {
    const store = await getStore();
    await store.setJson({ namespace: NAMESPACE, table: T_INDEX, key: WORKFLOWS_KEY, value: list });
}

/** 读取缓存的 lora 列表；没有返回 null。 */
export async function loadLoraList(): Promise<unknown[] | null> {
    try {
        const store = await getStore();
        const res = await store.tryGetJson({ namespace: NAMESPACE, table: T_INDEX, key: LORA_CACHE_KEY });
        if (!res.found || !Array.isArray(res.value)) {
            return null;
        }
        return res.value;
    } catch (err) {
        console.warn('[scu] 读取 lora 缓存失败:', err);
        return null;
    }
}

/** 覆盖写 lora 列表缓存。 */
export async function saveLoraCache(list: unknown[]): Promise<void> {
    const store = await getStore();
    await store.setJson({ namespace: NAMESPACE, table: T_INDEX, key: LORA_CACHE_KEY, value: list });
}

/** 可用模型/vae/编码器/采样器目录缓存 key（全局一份，手动刷新才更新）。 */
const MODEL_CATALOG_KEY = 'model_catalog';

/** 读取缓存的模型目录；没有返回 null。 */
export async function loadModelCatalog(): Promise<unknown | null> {
    try {
        const store = await getStore();
        const res = await store.tryGetJson({ namespace: NAMESPACE, table: T_INDEX, key: MODEL_CATALOG_KEY });
        if (!res.found || !res.value || typeof res.value !== 'object') {
            return null;
        }
        return res.value;
    } catch (err) {
        console.warn('[scu] 读取模型目录缓存失败:', err);
        return null;
    }
}

/** 覆盖写模型目录缓存。 */
export async function saveModelCatalog(catalog: unknown): Promise<void> {
    const store = await getStore();
    await store.setJson({ namespace: NAMESPACE, table: T_INDEX, key: MODEL_CATALOG_KEY, value: catalog });
}

/**
 * 拿一个分组：直接以 gallery 记录为准（不再扫盘过滤）。
 * current 是下标，越界或指向已删的图时回落到最后一版。
 */
export async function resolveGroup(hash: string): Promise<SlotGroup | null> {
    const map = await loadGalleryMap();
    const saved = map[hash];
    if (!saved) {
        return null;
    }
    const versions = (Array.isArray(saved.versions) ? saved.versions : [])
        .filter((v) => typeof v === 'number')
        .sort((a, b) => a - b);
    if (!versions.length) {
        return null;
    }
    // 原来的 current 是下标，但可能因为删图导致错位：用「当时指向的时间戳」重新定位。
    const savedStamp = saved.versions?.[saved.current];
    let idx = versions.indexOf(savedStamp);
    if (idx < 0) {
        idx = versions.length - 1;
    }
    return { versions, current: idx, user: saved.user ?? '', char: saved.char ?? '' };
}

/**
 * 把分组当前指针直接指到某张图（大图里翻到最后那张，退出后正文跟着显示它）。
 * 只在分组记录的版本里找；找不到返回 false。
 */
export async function setVersionToStamp(hash: string, stamp: number): Promise<boolean> {
    const map = await loadGalleryMap();
    const saved = map[hash];
    if (!saved) {
        return false;
    }
    const versions = (Array.isArray(saved.versions) ? saved.versions : [])
        .filter((v) => typeof v === 'number')
        .sort((a, b) => a - b);
    const idx = versions.indexOf(stamp);
    if (idx < 0) {
        return false;
    }
    if (saved.current === idx && versions.length === (saved.versions?.length ?? 0)) {
        return false;
    }
    map[hash] = { ...saved, versions, current: idx };
    await saveGalleryMap(map);
    return true;
}

/** 记录一张新图到分组末尾，并设为当前显示。 */
export async function registerImage(hash: string, stamp: number, user: string, char: string): Promise<void> {
    const map = await loadGalleryMap();
    const prev = map[hash];
    const versions = prev ? [...prev.versions.filter((v) => v !== stamp), stamp].sort((a, b) => a - b) : [stamp];
    map[hash] = { versions, current: versions.length - 1, user, char };
    await saveGalleryMap(map);
    // 落盘后把这个 stamp 的记忆补进反查表，后续读图/删图不用再扫表
    stampIndexLoaded = true;
    stampTableCache.set(stamp, groupKey(user, char));
    document.dispatchEvent(
        new CustomEvent<GalleryChangedDetail>(GALLERY_CHANGED_EVENT, {
            detail: { type: 'add', stamp, user, char, ext: 'webp' },
        }),
    );
}

/** 批量记录多张新图：一次读改写分组映射，避免逐张整表读写。不广播逐个事件（调用方重扫兜底）。 */
export async function registerImages(entries: Array<{ hash: string; stamp: number; user: string; char: string }>): Promise<void> {
    if (!entries.length) {
        return;
    }
    const map = await loadGalleryMap();
    for (const { hash, stamp, user, char } of entries) {
        const prev = map[hash];
        const versions = prev ? [...prev.versions.filter((v) => v !== stamp), stamp].sort((a, b) => a - b) : [stamp];
        map[hash] = { versions, current: versions.length - 1, user, char };
    }
    await saveGalleryMap(map);
    stampIndexLoaded = true;
    for (const { stamp, user, char } of entries) {
        stampTableCache.set(stamp, groupKey(user, char));
    }
}

/** 批量把多个 stamp 移到 history：一次读改写 gallery 与 history。 */
export async function archiveStamps(stamps: number[]): Promise<void> {
    if (!stamps.length) {
        return;
    }
    const map = await loadGalleryMap();
    const history = await loadHistory();
    const owners: Array<{ stamp: number; owner: { user: string; char: string } | null }> = [];
    let hasOwner = false;
    for (const stamp of stamps) {
        let owner: { user: string; char: string } | null = null;
        for (const [hash, group] of Object.entries(map)) {
            if (!group?.versions?.includes(stamp)) {
                continue;
            }
            owner = { user: group.user ?? '', char: group.char ?? '' };
            const versions = group.versions.filter((v) => v !== stamp);
            if (versions.length) {
                const current = Math.min(group.current, versions.length - 1);
                map[hash] = { ...group, versions, current };
            } else {
                delete map[hash];
            }
        }
        if (owner) {
            history[String(stamp)] = owner;
            hasOwner = true;
        }
        owners.push({ stamp, owner });
    }
    if (hasOwner) {
        await saveGalleryMap(map);
        await saveHistory(history);
    }
    for (const { stamp, owner } of owners) {
        if (!owner) {
            continue;
        }
        const table = stampTableCache.get(stamp) ?? groupKey(owner.user, owner.char);
        await deleteOrphanMetaMdInTable(table, stamp);
    }
}

/** 在当前分组记录的版本里前后移动下标（首尾循环）。返回是否移动成功。 */
export async function stepVersion(hash: string, direction: 1 | -1): Promise<boolean> {
    const map = await loadGalleryMap();
    const saved = map[hash];
    if (!saved) {
        return false;
    }
    const versions = (Array.isArray(saved.versions) ? saved.versions : [])
        .filter((v) => typeof v === 'number')
        .sort((a, b) => a - b);
    if (versions.length < 2) {
        return false;
    }
    let nextIdx = saved.current + direction;
    if (nextIdx < 0) {
        nextIdx = versions.length - 1;
    } else if (nextIdx >= versions.length) {
        nextIdx = 0;
    }
    map[hash] = { ...saved, versions, current: nextIdx };
    await saveGalleryMap(map);
    return true;
}

/** 从最终工作流里提取写 md 用的关键参数。 */
export interface WorkflowSummary {
    model?: string;
    sampler?: string;
    seed?: string;
    negative?: string;
    lora?: string;
    /** 正面提示词模板（StringFormat 节点的 f_string）。 */
    positive?: string;
}

/** 把 lora 条目拼成 md 里的一行摘要：`名字(强度, 文本); 名字(...);`。空列表返回 undefined。 */
function summarizeLoraEntries(entries: Array<{ lora: string; weight: number; text_encoder_weight: number }>): string | undefined {
    if (!entries.length) {
        return undefined;
    }
    return (
        entries
            .map((it) => {
                const name = String(it.lora ?? '')
                    .replace(/^.*[\\/]/, '')
                    .replace(/\.safetensors$/i, '');
                return `${name}(${it.weight ?? 1}, ${it.text_encoder_weight ?? 1})`;
            })
            .join('; ') + ';'
    );
}

/** 扫描最终工作流，拼出 md 需要的模型/采样器/种子/负面/lora 摘要。 */
export function summarizeWorkflow(workflow: Record<string, unknown>): WorkflowSummary {
    const out: WorkflowSummary = {};
    const negatives: string[] = [];

    for (const [nodeId, raw] of Object.entries(workflow)) {
        if (!raw || typeof raw !== 'object') {
            continue;
        }
        const node = raw as { class_type?: string; inputs?: Record<string, unknown> };
        const cls = node.class_type ?? '';
        const inputs = node.inputs ?? {};

        // 模型名：各种 loader 的 ckpt/unet 名
        if (!out.model) {
            for (const k of ['ckpt_name', 'unet_name', 'model_name']) {
                const v = inputs[k];
                if (typeof v === 'string' && v) {
                    out.model = v.replace(/\.(safetensors|ckpt|gguf)$/i, '');
                    break;
                }
            }
        }

        // 采样器：KSampler 的 sampler_name + scheduler
        if (/KSampler/i.test(cls) && (inputs.sampler_name || inputs.scheduler)) {
            const sn = typeof inputs.sampler_name === 'string' ? inputs.sampler_name : '';
            const sc = typeof inputs.scheduler === 'string' ? inputs.scheduler : '';
            out.sampler = [sn, sc].filter(Boolean).join(' / ');
            if (out.seed === undefined && inputs.seed !== undefined) {
                out.seed = String(inputs.seed);
            }
        }

        // lora 堆摘要（weilin / rgthree 均支持）：只记真正启用的，被关闭(hidden)的不算
        if (isLoraNodeClass(cls)) {
            const enabled = readLoraStack(workflow, nodeId).filter((e) => e.hidden !== true);
            out.lora = summarizeLoraEntries(enabled);
        }

        // 正面提示词模板：StringFormat 节点的 f_string 字面值（如 "{a}"）
        if (/StringFormat/i.test(cls) && typeof inputs.f_string === 'string' && inputs.f_string) {
            out.positive = inputs.f_string;
        }

        // 负面提示词：CLIPTextEncode 里带 negative 字样的，或连到 KSampler.negative 的
        if (/CLIPTextEncode/i.test(cls) && typeof inputs.text === 'string') {
            const title = String((raw as { _meta?: { title?: string } })._meta?.title ?? '');
            if (/负面|negative/i.test(title)) {
                negatives.push(inputs.text);
            }
        }
    }

    if (negatives.length) {
        out.negative = negatives.join('\n');
    }
    return out;
}
export async function toWebp(blob: Blob, quality = 0.99): Promise<Blob> {
    try {
        const bitmap = await createImageBitmap(blob);
        const canvas = document.createElement('canvas');
        canvas.width = bitmap.width;
        canvas.height = bitmap.height;
        const ctx2d = canvas.getContext('2d');
        if (!ctx2d) {
            bitmap.close();
            return blob;
        }
        ctx2d.drawImage(bitmap, 0, 0);
        bitmap.close();
        const webp = await new Promise<Blob | null>((resolve) => {
            canvas.toBlob((b) => resolve(b), 'image/webp', quality);
        });
        return webp ?? blob;
    } catch (err) {
        console.warn('[scu] 转 webp 失败，保留原图:', err);
        return blob;
    }
}

/** YAML 单引号字符串转义（内部单引号翻倍）。 */
function yamlQuote(s: string): string {
    return `'${s.replace(/'/g, "''")}'`;
}

/**
 * 拼参数 md，遵循用户的 Obsidian 标准格式：
 *   - YAML frontmatter（tags / cover / model / Sampler / seed / LoRA / 正负提示词 / ImportTime）
 *   - 正文放提示词（上下空行）
 *   - 末尾 ![[文件名.webp]] 嵌入图片
 */
export function buildMetaMd(entry: GalleryEntry): string {
    const file = `${entry.stamp}.${entry.ext}`;
    const when = new Date(entry.stamp);
    const pad = (n: number) => String(n).padStart(2, '0');
    const importTime = `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}:${pad(when.getSeconds())}`;

    const fm: string[] = ['---', 'tags:', '- image', `cover: '[[${file}]]'`];
    if (entry.model) {
        fm.push(`model: ${entry.model}`);
    }
    if (entry.sampler) {
        fm.push('Sampler:', `- ${entry.sampler}`);
    }
    if (entry.seed !== undefined && entry.seed !== '') {
        fm.push(`seed: ${yamlQuote(String(entry.seed))}`);
    }
    if (entry.lora) {
        fm.push(`LoRA: ${entry.lora}`);
    }
    if (entry.positive) {
        fm.push(`🟢positive: ${yamlQuote(entry.positive)}`);
    }
    if (entry.negative) {
        fm.push('🔴negative: |-');
        for (const line of entry.negative.split('\n')) {
            fm.push(`  ${line}`);
        }
    }
    // user / char 供 Obsidian 检索（Dataview / 搜索）
    if (entry.user) {
        fm.push(`user: ${yamlQuote(entry.user)}`);
    }
    if (entry.char) {
        fm.push(`char: ${yamlQuote(entry.char)}`);
    }
    fm.push(`ImportTime: ${importTime}`, '---', '');

    return `${fm.join('\n')}\n${entry.prompt}\n\n![[${file}]]\n`;
}
