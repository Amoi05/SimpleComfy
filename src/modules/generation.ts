/**
 * 生成队列：并发控制 + 提交 ComfyUI + 轮询出图 + 落盘。
 *
 * 并发上限取 settings.concurrency（默认 1）。任务先排队，有槽位才真正提交。
 * 队列状态通过 subscribe() 推给 UI；所有错误只记日志，任务标记为 failed 不抛出。
 */

import {
    extractFailureReason,
    fetchHistory,
    fetchView,
    interruptCurrent,
    isPromptStillQueued,
    pickFirstImage,
    queuePrompt,
} from './comfy-api';
import { getActiveWorkflow, getSettings } from './config';
import { ctx } from './st';
import {
    buildMetaMd,
    makeThumbnail,
    newStamp,
    registerImage,
    saveImageBlob,
    saveMetaMd,
    saveThumbBlob,
    summarizeWorkflow,
    toWebp,
    type GalleryEntry,
} from './store';
import { buildFinalWorkflow, cloneWorkflow } from './workflow-params';

export type TaskStatus = 'queued' | 'running' | 'done' | 'failed' | 'canceled';

/** 一个生成任务。 */
export interface GenTask {
    /** 本地任务 id。 */
    id: string;
    /** 提示词。 */
    prompt: string;
    /** 宽高（缺省用设置里的默认值）。 */
    width?: number;
    /** 高（缺省用设置里的默认值）。 */
    height?: number;
    /** 归属分组的键（正文提示词哈希）；为空表示正文没有标记，只入库不挂分组。 */
    groupHash?: string;
    status: TaskStatus;
    /** 失败/取消原因。 */
    error?: string;
    /** 出图完成后的图库记录。 */
    result?: GalleryEntry;
    /** 提交后拿到的 ComfyUI prompt_id（用于显示/排查）。 */
    comfyPromptId?: string;
    /** 成功回调（图库记录）。 */
    onDone?: (entry: GalleryEntry) => void;
    /** 失败回调。 */
    onError?: (message: string) => void;
    /** 进度回调：任务进入 running（开始生成）时触发，elapsedSec 为已生成秒数。 */
    onProgress?: (status: TaskStatus, elapsedSec: number) => void;
    createdAt: number;
    /** 进入 running（开始生成）的时间戳，作为耗时计时起点。 */
    startedAt?: number;
    /** 任务结束（完成/失败/取消）的时间戳。 */
    finishedAt?: number;
    /** 按下生成那一刻的工作流快照，排到时按这份生图（排队期间切换工作流不影响）。 */
    workflowSnapshot?: {
        name: string;
        workflow: Record<string, unknown>;
        randomizeKeys?: Record<string, string[]>;
    };
}

const tasks: GenTask[] = [];
let runningCount = 0;
const listeners = new Set<(list: GenTask[]) => void>();
const clientId = `scu-${Math.random().toString(36).slice(2, 10)}`;
/** 正在运行的任务的取消标记：任务 id → 是否已请求取消。 */
const cancelFlags = new Map<string, boolean>();

function notify(): void {
    const snapshot = tasks.map((t) => ({ ...t }));
    for (const fn of listeners) {
        try {
            fn(snapshot);
        } catch (err) {
            console.error('[scu] 队列监听回调出错:', err);
        }
    }
}

/** 订阅队列变化，返回取消订阅函数。 */
export function subscribe(fn: (list: GenTask[]) => void): () => void {
    listeners.add(fn);
    fn(tasks.map((t) => ({ ...t })));
    return () => listeners.delete(fn);
}

/** 当前队列快照（供面板展示）。 */
export function getQueueSnapshot(): { queued: number; running: number; list: GenTask[] } {
    return {
        queued: tasks.filter((t) => t.status === 'queued').length,
        running: tasks.filter((t) => t.status === 'running').length,
        list: tasks.map((t) => ({ ...t })),
    };
}

/**
 * 提交一个新任务到队列。
 *
 * 返回值：
 * - `{ id, duplicate: false }`：新建并入队成功，`id` 是新任务 id。
 * - `{ id, duplicate: true }`：同 groupHash 已有活跃任务，未入队，`id` 是那个活跃任务 id。
 * - `null`：预检失败（没选工作流），未入队。
 *
 * 查重与入队在这里原子完成：调用方不需要（也不该）自己先查重。
 */
export function enqueueTask(opts: Omit<GenTask, 'id' | 'status' | 'createdAt'>): { id: string; duplicate: boolean } | null {
    // 先查重：同位置（groupHash）已有活跃任务就直接返回它，省掉深拷贝工作流。
    if (opts.groupHash) {
        const active = findActiveTaskByGroup(opts.groupHash);
        if (active) {
            return { id: active.id, duplicate: true };
        }
    }
    // 按下生成这一刻就把当前工作流快照下来（深拷贝），排到时按这份生图，
    // 避免排队期间切换工作流导致排到的任务用了新工作流。
    const cfg = getActiveWorkflow(getSettings());
    if (!cfg) {
        return null;
    }
    const workflowSnapshot = {
        name: cfg.name,
        workflow: cloneWorkflow(cfg.workflow),
        randomizeKeys: cfg.randomizeKeys
            ? (JSON.parse(JSON.stringify(cfg.randomizeKeys)) as Record<string, string[]>)
            : undefined,
    };
    const task: GenTask = {
        ...opts,
        workflowSnapshot,
        id: `t${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        status: 'queued',
        createdAt: Date.now(),
    };
    tasks.push(task);
    notify();
    void pump();
    return { id: task.id, duplicate: false };
}

/** 清掉已完成/失败/已取消的任务记录。 */
export function clearFinished(): void {
    for (let i = tasks.length - 1; i >= 0; i--) {
        const s = tasks[i].status;
        if (s === 'done' || s === 'failed' || s === 'canceled') {
            tasks.splice(i, 1);
        }
    }
    notify();
}

/** 取某个任务当前状态；任务不存在返回 null。 */
export function getTaskStatus(taskId: string): TaskStatus | null {
    return tasks.find((x) => x.id === taskId)?.status ?? null;
}

/**
 * 按分组哈希找「还在排队 / 生成中」的任务。
 *
 * 一段正文位置（同 groupHash）同时只该有一个活跃任务：卡片状态只挂在 DOM 上，
 * 酒馆重建消息 DOM 时状态会丢，靠这个查重既能防重复入队，也能让重建后的卡片把状态对回来。
 */
export function findActiveTaskByGroup(groupHash: string): GenTask | null {
    if (!groupHash) {
        return null;
    }
    return (
        tasks.find(
            (t) =>
                t.groupHash === groupHash &&
                (t.status === 'queued' || t.status === 'running') &&
                // 用户已经点过打断（running 的取消是异步的，状态要等下次轮询才变）：
                // 这类任务不该再被当成「占位」，否则打断了却点不了重新生成
                !cancelFlags.get(t.id),
        ) ?? null
    );
}

/** 取消还在排队的任务（还没提交给 ComfyUI 的那些）。返回取消数量。 */
export function cancelQueued(): number {
    let n = 0;
    for (const t of tasks) {
        if (t.status === 'queued') {
            t.status = 'canceled';
            t.error = '已取消（排队中）';
            t.finishedAt = Date.now();
            n++;
            try {
                t.onError?.('已取消');
            } catch {
                /* ignore */
            }
        }
    }
    if (n) {
        notify();
    }
    return n;
}

/** 取消单个任务。排队中直接标记；运行中的标记取消并请求打断 ComfyUI。 */
export async function cancelTask(taskId: string): Promise<void> {
    const t = tasks.find((x) => x.id === taskId);
    if (!t) {
        return;
    }
    if (t.status === 'queued') {
        t.status = 'canceled';
        t.error = '已取消（排队中）';
        t.finishedAt = Date.now();
        notify();
        try {
            t.onError?.('已取消');
        } catch {
            /* ignore */
        }
        return;
    }
    if (t.status === 'running') {
        cancelFlags.set(taskId, true);
        const baseUrl = getSettings().baseUrl?.trim();
        if (baseUrl) {
            await interruptCurrent(baseUrl).catch((err) => console.warn('[scu] 打断失败:', err));
        }
    }
}

/** 取消全部：清空排队的，并打断正在运行的。 */
export async function cancelAll(): Promise<void> {
    for (const t of tasks) {
        if (t.status === 'queued') {
            t.status = 'canceled';
            t.error = '已取消（排队中）';
            t.finishedAt = Date.now();
            try {
                t.onError?.('已取消');
            } catch {
                /* ignore */
            }
        } else if (t.status === 'running') {
            cancelFlags.set(t.id, true);
        }
    }
    notify();
    const baseUrl = getSettings().baseUrl?.trim();
    if (baseUrl) {
        await interruptCurrent(baseUrl).catch((err) => console.warn('[scu] 打断失败:', err));
    }
}

/** 拉满并发槽位。 */
async function pump(): Promise<void> {
    const limit = Math.max(1, getSettings().concurrency || 1);
    while (runningCount < limit) {
        const next = tasks.find((t) => t.status === 'queued');
        if (!next) {
            break;
        }
        next.status = 'running';
        next.startedAt = Date.now();
        runningCount++;
        notify();
        try {
            next.onProgress?.('running', 0);
        } catch (err) {
            console.error('[scu] onProgress 回调出错:', err);
        }
        void runTask(next).finally(() => {
            runningCount--;
            void pump();
        });
    }
}

/**
 * 轮询 history 直到出图、失败、超时、连不上或被取消。
 *
 * 判定失败不看等了多久，只看「ComfyUI 那边还在不在跑」：
 * 任务已经不在 /queue 里、history 又没有图，就是失败了——哪怕超时时间还剩很多。
 * 这样首次加载模型再慢也能正常等，而 lora 缺失这类执行期错误能几秒内就报出来。
 *
 * 之所以不能只信 status_str：实测 ComfyUI 遇到 lora 文件缺失这类错误时，
 * 可能因为节点输出被缓存而把任务记成 status=success，但一张图都没有。
 *
 * 超时秒数 <= 0 表示「一直等待」：不设时间上限，
 * 只有出图 / 执行失败 / 用户主动取消 / 连续 3 次连不上 ComfyUI 才会结束。
 *
 * 「连不上」判定（连续 3 次命中才报错，任一命中即计一次）：
 *   1. fetchHistory 请求本身失败（网络错误 / 超时）
 *   2. 查询 /queue 失败（网络错误 / 超时）
 *   3. 任务已不在队列里且 history 无图（ComfyUI 已结束但没产出）
 * 只要某次轮询拿到正常响应（history 有结果或还在队列），计数就归零。
 */
async function waitForImage(baseUrl: string, promptId: string, timeoutSec: number, taskId: string) {
    // 0 或负数 = 一直等待，不设时间上限
    const infinite = !(timeoutSec > 0);
    const timeoutMs = infinite ? 0 : timeoutSec * 1000;
    const start = Date.now();
    // 连续命中「连不上」的次数：网络失败 / 查队列失败 / 已出队无图，都算一次
    let consecutiveMisses = 0;
    const MISS_GRACE = 3;

    while (infinite || Date.now() - start < timeoutMs) {
        if (cancelFlags.get(taskId)) {
            throw new CanceledError();
        }
        await new Promise((r) => window.setTimeout(r, 1500));
        if (cancelFlags.get(taskId)) {
            throw new CanceledError();
        }

        // 拉 history：请求失败（网络抖动 / ComfyUI 连不上）计入「连不上」，不立刻判死
        let entry: Awaited<ReturnType<typeof fetchHistory>>;
        try {
            entry = await fetchHistory(baseUrl, promptId);
        } catch (err) {
            console.warn('[scu] 查询 history 失败，本次计为连不上:', err);
            consecutiveMisses++;
            if (consecutiveMisses >= MISS_GRACE) {
                throw new Error(`连续 ${MISS_GRACE} 次连不上 ComfyUI（查询 history 失败：${(err as Error).message}）`);
            }
            continue;
        }

        if (entry) {
            const img = pickFirstImage(entry);
            if (img) {
                return img;
            }
            if (entry.status?.status_str === 'error') {
                const reason = extractFailureReason(entry);
                throw new Error(reason ? `ComfyUI 执行失败：${reason}` : 'ComfyUI 执行失败');
            }
            // 没图但标记完成：可能是 outputs 还没写入，再确认一次再判失败
            if (entry.status?.completed) {
                const confirm = await fetchHistory(baseUrl, promptId);
                const confirmImg = confirm ? pickFirstImage(confirm) : null;
                if (confirmImg) {
                    return confirmImg;
                }
                const reason = extractFailureReason(confirm ?? entry);
                throw new Error(reason ? `ComfyUI 未返回图片：${reason}` : 'ComfyUI 未返回图片（检查工作流输出节点和 lora 是否都存在）');
            }
        }

        // 查询队列：失败计入「连不上」，不立刻判死
        let queued: boolean;
        try {
            queued = await isPromptStillQueued(baseUrl, promptId);
        } catch (err) {
            console.warn('[scu] 查询队列失败，本次计为连不上:', err);
            consecutiveMisses++;
            if (consecutiveMisses >= MISS_GRACE) {
                throw new Error(`连续 ${MISS_GRACE} 次连不上 ComfyUI（查询队列失败：${(err as Error).message}）`);
            }
            continue;
        }

        if (!queued && !entry) {
            // 已经不在队列里，history 又没有图，说明任务已经结束但没产出
            consecutiveMisses++;
            if (consecutiveMisses >= MISS_GRACE) {
                throw new Error('ComfyUI 任务已结束但没有产出图片（可能是 lora 文件缺失或工作流输出节点异常）');
            }
        } else {
            // 这次轮询拿到正常响应（有 history 或还在队列），连不上计数归零
            consecutiveMisses = 0;
        }
    }
    const minutes = Math.round(timeoutMs / 60000);
    throw new Error(minutes >= 1 ? `等待出图超时（${minutes} 分钟）` : `等待出图超时（${Math.round(timeoutMs / 1000)} 秒）`);
}

/** 用户主动取消时抛的错误，用于和普通失败区分。 */
class CanceledError extends Error {
    constructor() {
        super('已取消');
        this.name = 'CanceledError';
    }
}

/** 执行一个任务。 */
async function runTask(task: GenTask): Promise<void> {
    const settings = getSettings();
    // 只用按下生成那一刻快照下来的工作流，不现场读当前选中项。
    const snap = task.workflowSnapshot;
    if (!snap) {
        fail(task, '未选择工作流');
        return;
    }
    const baseUrl = settings.baseUrl?.trim();
    if (!baseUrl) {
        fail(task, '未配置 ComfyUI 地址');
        return;
    }

    const width = task.width && task.width > 0 ? task.width : settings.defaultWidth;
    const height = task.height && task.height > 0 ? task.height : settings.defaultHeight;

    try {
        const finalWf = buildFinalWorkflow(snap.workflow, snap.randomizeKeys, {
            prompt: task.prompt,
            width,
            height,
        });

        const submitted = await queuePrompt(baseUrl, finalWf, clientId);
        task.comfyPromptId = submitted.prompt_id;
        notify();
        const imgRef = await waitForImage(baseUrl, submitted.prompt_id, settings.timeoutSec, task.id);
        if (!imgRef) {
            fail(task, '未返回图片');
            return;
        }

        const rawBlob = await fetchView(baseUrl, imgRef);
        const keepPng = settings.saveOriginal;

        // 始终存一份 webp 作加载用；png 模式再额外存一份原始 png 作备份存档（不参与加载）。
        const stamp = newStamp();
        const c = ctx();
        const user = c?.name1 ?? '';
        const char = c?.name2 ?? '';
        const webpBlob = await toWebp(rawBlob, 0.99);
        await saveImageBlob(stamp, 'webp', webpBlob, user, char);
        if (keepPng) {
            try {
                await saveImageBlob(stamp, 'png', rawBlob, user, char);
            } catch (err) {
                console.warn('[scu] 保存 png 备份失败（不影响出图）:', err);
            }
        }

        // 顺带生成小缩略图（图库网格用），失败不影响主流程。
        try {
            const thumb = await makeThumbnail(webpBlob);
            if (thumb) {
                await saveThumbBlob(stamp, thumb);
            }
        } catch (err) {
            console.warn('[scu] 保存缩略图失败（不影响生成）:', err);
        }

        const info = summarizeWorkflow(finalWf);
        const entry: GalleryEntry = {
            stamp,
            prompt: task.prompt,
            width,
            height,
            ext: 'webp',
            workflowName: snap.name,
            model: info.model,
            sampler: info.sampler,
            seed: info.seed,
            lora: info.lora,
            negative: info.negative,
            positive: info.positive,
            user,
            char,
        };

        await saveMetaMd(stamp, buildMetaMd(entry), user, char);

        if (task.groupHash) {
            await registerImage(task.groupHash, stamp, user, char);
        }

        cancelFlags.delete(task.id);
        task.status = 'done';
        task.result = entry;
        task.finishedAt = Date.now();
        notify();
        try {
            task.onDone?.(entry);
        } catch (err) {
            console.error('[scu] onDone 回调出错:', err);
        }
    } catch (err) {
        cancelFlags.delete(task.id);
        if (err instanceof CanceledError) {
            task.status = 'canceled';
            task.error = '已取消';
            task.finishedAt = Date.now();
            notify();
            try {
                task.onProgress?.('canceled', task.startedAt ? Math.round((Date.now() - task.startedAt) / 1000) : 0);
            } catch {
                /* ignore */
            }
            try {
                task.onError?.('已取消');
            } catch {
                /* ignore */
            }
            return;
        }
        const msg = (err as Error).message || String(err);
        console.error('[scu] 生成失败:', err);
        fail(task, msg);
    }
}

function fail(task: GenTask, message: string): void {
    cancelFlags.delete(task.id);
    task.status = 'failed';
    task.error = message;
    task.finishedAt = Date.now();
    notify();
    try {
        task.onProgress?.('failed', task.startedAt ? Math.round((Date.now() - task.startedAt) / 1000) : 0);
    } catch (err) {
        console.error('[scu] onProgress 回调出错:', err);
    }
    try {
        task.onError?.(message);
    } catch (err) {
        console.error('[scu] onError 回调出错:', err);
    }
}
