/**
 * 重建图库索引：把 store 里已存在、但还没写进 gallery.json 的 webp 补登记。
 *
 * 用途：连接失败时手动把跑出来的图塞进 user×char 分组目录，点一下这个按钮，
 * 这些图就能出现在图库网格与正文槽位里（正文槽位靠 promptHash 对回分组）。
 *
 * 图片格式转换（转 webp / 补 md / 改时间戳命名）由外部流程负责，本模块只登记索引：
 *   - 只登记 webp（png 仅作备份）；无 png/webp 对应的残留 md 会被清理；
 *   - stamp = 文件名去掉 .webp（外部流程已把文件夹改为时间戳命名）；
 *   - prompt 取同名 md 正文，缺失用 '1girl,solo' 兜底；
 *   - user/char 取同名 md 的 frontmatter，缺失时从同目录已索引图反推，仍缺则跳过；
 *   - 已在 gallery 的图不会重复登记，只有搜索索引缺条目时才补读其 md。
 */

import {
    archiveStamps,
    buildSearchEntry,
    cacheStampTable,
    deleteBlobKey,
    deleteThumbBlob,
    listGroupTables,
    listTableKeys,
    listThumbKeys,
    loadGalleryMap,
    loadImageBlob,
    loadSearchIndex,
    makeThumbnail,
    parseMdPrompt,
    promptHash,
    readBlobText,
    registerImages,
    saveSearchIndexMap,
    saveThumbBlob,
    type SearchIndexEntry,
} from './store';

/**
 * promptHash 的兜底：md 里没有正文提示词时，不能用一个固定字符串算哈希，
 * 否则成百上千张图会挤进同一个分组、user/char 被最后一张覆盖。
 * 用 stamp 拼进哈希，保证每张图分组唯一。
 */
export function fallbackHash(stamp: number): string {
    return promptHash(`__scu_fallback__${stamp}`);
}

/** 重建索引的并发上限（读 md / 生成缩略图这类 IO 较重的任务并发跑）。 */
const LOAD_CONCURRENCY = 8;

/** 并发池：按 limit 并发执行一批异步任务，全部结束后 resolve（单任务出错只记日志）。 */
async function runPool(tasks: (() => Promise<void>)[], limit: number): Promise<void> {
    let cursor = 0;
    const runners: Promise<void>[] = [];
    const worker = async (): Promise<void> => {
        while (cursor < tasks.length) {
            const task = tasks[cursor++];
            try {
                await task();
            } catch (err) {
                console.warn('[scu] 重建索引任务出错:', err);
            }
        }
    };
    const n = Math.min(limit, tasks.length);
    for (let i = 0; i < n; i++) {
        runners.push(worker());
    }
    await Promise.all(runners);
}

/** 从 md frontmatter 里取 user / char；读不到返回 null。 */
function parseUserChar(md: string): { user: string; char: string } | null {
    const fm = /^---\r?\n([\s\S]*?)\r?\n---/.exec(md);
    if (!fm) {
        return null;
    }
    let user = '';
    let char = '';
    for (const line of fm[1].split(/\r?\n/)) {
        const m = /^([A-Za-z_]+):\s*(.*)$/.exec(line.trim());
        if (!m) {
            continue;
        }
        const key = m[1].toLowerCase();
        if (key !== 'user' && key !== 'char') {
            continue;
        }
        let value = m[2].trim();
        // 去掉 YAML 单引号包裹
        if (/^'.*'$/.test(value)) {
            value = value.slice(1, -1).replace(/''/g, "'");
        }
        if (key === 'user') {
            user = value;
        } else {
            char = value;
        }
    }
    if (!user || !char) {
        return null;
    }
    return { user, char };
}

/** 重建索引结果统计。 */
export interface RebuildResult {
    /** 新加入索引的张数。 */
    added: number;
    /** 新写入搜索索引的条数。 */
    searchAdded: number;
    /** 已在索引、跳过的张数。 */
    alreadyIndexed: number;
    /** 因缺 user/char 等原因跳过的张数。 */
    skipped: number;
    /** 补生成的缩略图张数。 */
    thumbsCreated: number;
    /** 清理掉的孤立缩略图张数。 */
    thumbsDeleted: number;
    /** 清理掉的无图 md 张数。 */
    mdDeleted: number;
}

/** 重建索引分两个阶段：先重建索引，再缩略图清洗。 */
export type RebuildPhase = 'index' | 'thumb';

/** 重建索引进度回调：阶段 / 已处理张数 / 总张数 / 当前阶段文案。 */
export type RebuildProgress = (phase: RebuildPhase, done: number, total: number, label?: string) => void;

/**
 * 扫描所有分组目录，把不在 gallery.json 里的 webp 加入索引。
 * 任何错误只记日志不冒泡；返回统计结果供提示。
 * 传入 onProgress 时逐张回调进度（图多时用于展示进度，避免看起来像卡死）。
 */
export async function rebuildIndex(onProgress?: RebuildProgress): Promise<RebuildResult> {
    const result: RebuildResult = { added: 0, searchAdded: 0, alreadyIndexed: 0, skipped: 0, thumbsCreated: 0, thumbsDeleted: 0, mdDeleted: 0 };
    onProgress?.('index', 0, 0, '正在扫描目录…');

    const map = await loadGalleryMap();
    const searchIndex = await loadSearchIndex();

    // 已索引的 stamp → 它所属分组的 user/char（用于同目录反推兜底）
    const indexed = new Map<number, { user: string; char: string }>();
    for (const group of Object.values(map)) {
        for (const stamp of group.versions ?? []) {
            if (typeof stamp === 'number') {
                indexed.set(stamp, { user: group.user ?? '', char: group.char ?? '' });
            }
        }
    }

    const tables = await listGroupTables();

    // 第一遍：只读 key，收集待处理项、孤儿 md，并顺带记录现存图（替代后续 scanImages 全量扫）。
    const pending: Array<{ table: string; key: string; stamp: number }> = [];
    // 已在图库、但搜索索引缺条目的老图 → 只读 md 补搜索索引
    const searchBackfill: Array<{ table: string; stamp: number }> = [];
    const orphanMds: Array<{ table: string; key: string }> = [];
    const images = new Map<number, string>();
    for (const table of tables) {
        let keys: string[];
        try {
            keys = await listTableKeys(table);
        } catch (err) {
            console.warn('[scu] 重建索引：读取目录失败:', table, err);
            continue;
        }
        const imageStamps = new Set<number>();
        const mdItems: Array<{ stamp: number; key: string }> = [];
        for (const key of keys) {
            const img = /^(\d+)\.(png|webp)$/i.exec(key);
            if (img) {
                const stamp = Number(img[1]);
                imageStamps.add(stamp);
                cacheStampTable(stamp, table);
                const isWebp = /\.webp$/i.test(key);
                if (isWebp) {
                    if (!indexed.has(stamp)) {
                        pending.push({ table, key, stamp });
                    } else if (!searchIndex.has(stamp)) {
                        searchBackfill.push({ table, stamp });
                    }
                }
                const prevExt = images.get(stamp);
                if (isWebp || !prevExt) {
                    images.set(stamp, isWebp ? 'webp' : 'png');
                }
                continue;
            }
            const md = /^(\d+)\.md$/i.exec(key);
            if (md) {
                mdItems.push({ stamp: Number(md[1]), key });
            }
        }
        // 无 png/webp 对应的残留 md → 记录待清理
        for (const { stamp, key } of mdItems) {
            if (!imageStamps.has(stamp)) {
                orphanMds.push({ table, key });
            }
        }
    }

    // 清理无图 md（缺图归档遗留 / 历史残留）
    for (const { table, key } of orphanMds) {
        await deleteBlobKey(table, key);
        result.mdDeleted++;
    }

    const mdKey = (table: string, stamp: number): string => `${table}\u0000${stamp}`;
    const mdWork = [...pending, ...searchBackfill];
    const total = mdWork.length;
    let done = 0;
    // 进度条以「读 md」为准：每读完一个参数文件推进一格（只读新图 + 搜索索引缺失的老图）
    onProgress?.('index', 0, total, total ? '正在读取参数文件…' : '没有需要读取的参数文件');

    const mdMap = new Map<string, string | null>();
    await runPool(
        mdWork.map((item) => async () => {
            mdMap.set(mdKey(item.table, item.stamp), await readBlobText(item.table, `${item.stamp}.md`));
            done++;
            onProgress?.('index', done, total, '正在读取参数文件…');
        }),
        LOAD_CONCURRENCY,
    );
    onProgress?.('index', total, total, '正在判定归属并登记索引…');

    // 第二遍：逐张判定归属，登记项先攒起来，最后一次性批量写入（避免逐张读改写整表）
    const dirOwnerCache = new Map<string, { user: string; char: string } | null>();
    // 搜索索引先攒在内存里，全部处理完一次性写回 kv（避免逐张读改写整表）
    const searchBuf = new Map<number, SearchIndexEntry>();
    const registerEntries: Array<{ hash: string; stamp: number; user: string; char: string }> = [];
    for (const { table, key, stamp } of pending) {
        const md = mdMap.get(mdKey(table, stamp)) ?? null;
        // 新图的搜索索引顺手一起写入
        if (md) {
            searchBuf.set(stamp, buildSearchEntry(md));
            result.searchAdded++;
        }

        if (indexed.has(stamp)) {
            result.alreadyIndexed++;
            continue;
        }

        // 该目录里已索引图反推出的 user/char（同目录必然同一 user×char），按目录缓存一次
        let dirOwner = dirOwnerCache.get(table);
        if (dirOwner === undefined) {
            dirOwner = null;
            try {
                const keys = await listTableKeys(table);
                for (const k of keys) {
                    const m = /^(\d+)\.webp$/i.exec(k);
                    if (!m) {
                        continue;
                    }
                    const owner = indexed.get(Number(m[1]));
                    if (owner && owner.user && owner.char) {
                        dirOwner = owner;
                        break;
                    }
                }
            } catch {
                dirOwner = null;
            }
            dirOwnerCache.set(table, dirOwner);
        }

        // 取 prompt 与 user/char
        const prompt = md ? parseMdPrompt(md) : null;
        const mdOwner = md ? parseUserChar(md) : null;
        const owner = mdOwner ?? dirOwner;

        if (!owner) {
            console.warn('[scu] 重建索引：缺 user/char，跳过:', table, key);
            result.skipped++;
            continue;
        }

        // md 没正文提示词时用 stamp 唯一化，避免所有无提示词的图挤进同一分组
        const hash = prompt ? promptHash(prompt) : fallbackHash(stamp);
        registerEntries.push({ hash, stamp, user: owner.user, char: owner.char });
        indexed.set(stamp, owner);
        if (!dirOwner) {
            dirOwner = owner;
            dirOwnerCache.set(table, owner);
        }
    }

    // 搜索索引缺条目的老图：只补搜索索引，不重复登记图库
    for (const { table, stamp } of searchBackfill) {
        const md = mdMap.get(mdKey(table, stamp)) ?? null;
        if (md) {
            searchBuf.set(stamp, buildSearchEntry(md));
            result.searchAdded++;
        }
    }

    // 一次性批量登记（一次读改写 gallery.json，避免逐张写放大）
    if (registerEntries.length) {
        onProgress?.('index', total, total, '正在写入图库索引…');
        try {
            await registerImages(registerEntries);
            result.added += registerEntries.length;
        } catch (err) {
            console.warn('[scu] 重建索引：批量登记失败:', err);
            result.skipped += registerEntries.length;
        }
    }

    // 把本次扫描到的索引条目合并进现有整表，最后一次性写回 kv（同时刷新内存缓存）
    if (searchBuf.size) {
        onProgress?.('index', total, total, '正在更新搜索索引…');
        const merged = await loadSearchIndex();
        for (const [stamp, entry] of searchBuf) {
            merged.set(stamp, entry);
        }
        await saveSearchIndexMap(merged);
    }

    // 缩略图对账（重建索引阶段完成后才开始）：大图缺缩略图 → 补建；缩略图无对应大图 → 删除。
    // 现存图 images 已由第一遍扫描顺带记录，不再重复全量扫描。

    // gallery 对账（旧数据迁移）：gallery 里有登记、但磁盘上已不存在的图 → 批量归档到 history。
    // 保持 gallery 只存现存图，日志仍能通过 history 统计到这些已删记录。
    const galleryMap = await loadGalleryMap();
    const archiveList: number[] = [];
    for (const group of Object.values(galleryMap)) {
        for (const stamp of group.versions ?? []) {
            if (typeof stamp === 'number' && !images.has(stamp)) {
                archiveList.push(stamp);
            }
        }
    }
    if (archiveList.length) {
        onProgress?.('index', total, total, '正在对账已移除的图片…');
        try {
            await archiveStamps(archiveList);
        } catch (err) {
            console.warn('[scu] 重建索引：批量归档失败:', err);
        }
    }

    let thumbKeys: Set<number>;
    try {
        thumbKeys = await listThumbKeys();
    } catch (err) {
        console.warn('[scu] 重建索引：读取缩略图列表失败:', err);
        thumbKeys = new Set<number>();
    }
    const missingThumbs: Array<{ stamp: number; ext: string }> = [];
    for (const [stamp, ext] of images) {
        if (!thumbKeys.has(stamp)) {
            missingThumbs.push({ stamp, ext });
        }
    }
    const orphanThumbs: number[] = [];
    for (const stamp of thumbKeys) {
        if (!images.has(stamp)) {
            orphanThumbs.push(stamp);
        }
    }

    const thumbTotal = missingThumbs.length + orphanThumbs.length;
    let thumbDone = 0;
    onProgress?.('thumb', thumbDone, thumbTotal, thumbTotal ? '正在清洗缩略图…' : '没有需要清洗的缩略图');

    await runPool(
        missingThumbs.map(({ stamp, ext }) => async () => {
            try {
                const orig = await loadImageBlob(stamp, ext);
                const thumb = await makeThumbnail(orig);
                if (thumb) {
                    await saveThumbBlob(stamp, thumb);
                    result.thumbsCreated++;
                }
            } catch (err) {
                console.warn('[scu] 重建索引：补缩略图失败:', stamp, err);
            }
            thumbDone++;
            onProgress?.('thumb', thumbDone, thumbTotal, '正在清洗缩略图…');
        }),
        4,
    );
    for (const stamp of orphanThumbs) {
        thumbDone++;
        try {
            await deleteThumbBlob(stamp);
            result.thumbsDeleted++;
        } catch (err) {
            console.warn('[scu] 重建索引：删除孤立缩略图失败:', stamp, err);
        }
        onProgress?.('thumb', thumbDone, thumbTotal, '正在清洗缩略图…');
    }
    onProgress?.('thumb', thumbTotal, thumbTotal, '缩略图清洗完成');

    console.log('[scu] 重建索引完成:', result);
    return result;
}
