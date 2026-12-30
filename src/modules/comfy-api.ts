/**
 * ComfyUI HTTP API 客户端。
 *
 * 所有请求都带超时，失败只抛带上下文信息的 Error，由调用方 catch 后转成 UI 提示，
 * 绝不把异常冒泡到酒馆。
 *
 * 实测可用接口（ComfyUI 0.46.0 + weilin-comfyui-tools）：
 *   GET  /system_stats                                   探活 / 版本 / 显存
 *   GET  /models/loras                                   原生 lora 文件名列表
 *   GET  /object_info                                    全部节点定义
 *   GET  /weilin/prompt_ui/api/lorainfo/api/loras/info   每个 lora 的详情（触发词 / 预览图 / 路径）
 *   GET  /rgthree/api/loras/info                         rgthree 自己的 lora 详情（结构同上）
 */

/** lora 详情，对应 weilin loras/info 的单个元素（已规范化）。 */
export interface LoraInfo {
    /** 相对 loras 目录的路径，如 "画师\\jadetilaurant.safetensors"，写回 lora_str 用的就是它。 */
    file: string;
    /** 绝对路径。 */
    path?: string;
    /** 已补全成绝对地址的预览图 URL 数组。 */
    images?: Array<{ url?: string; type?: string; [k: string]: unknown }>;
    /** 触发词（已从对象数组里提取成纯字符串）。 */
    trainedWords?: string[];
    /** civitai 模型名，可作为候选标题。 */
    name?: string;
    /** civitai 模型页地址（用于「在 civitai 查看」按钮），提取不到则 undefined。 */
    civitaiUrl?: string;
    /** 模型元数据。 */
    raw?: { metadata?: Record<string, unknown>; [k: string]: unknown };
    sha256?: string;
}

/**
 * 从 loras/info 条目里提取 civitai 模型页 URL。
 *
 * 实测结构：顶层 `links` 数组里常含 `https://civitai.com/models/<id>?modelVersionId=<vid>`；
 * 没有 links 时退回到 `raw.civitai` 的 `modelId` + `id` 拼出同一地址。
 */
/**
 * civitai 链接统一改跳 civitai.red（镜像站），缓存里的旧 .com 链接也一并替换。
 */
export function toCivitaiRed(url: string): string {
    return url.replace(/civitai\.com/gi, 'civitai.red');
}

function pickCivitaiUrl(item: Record<string, unknown>): string | undefined {
    const links = item.links;
    if (Array.isArray(links)) {
        const modelUrl = links.find(
            (l): l is string => typeof l === 'string' && /^https?:\/\/(www\.)?civitai\.(com|red)\/models\//i.test(l),
        );
        if (modelUrl) {
            return toCivitaiRed(modelUrl);
        }
        const anyUrl = links.find(
            (l): l is string => typeof l === 'string' && /^https?:\/\/(www\.)?civitai\.(com|red)\//i.test(l),
        );
        if (anyUrl) {
            return toCivitaiRed(anyUrl);
        }
    }
    const civitai = (item.raw as { civitai?: Record<string, unknown> } | undefined)?.civitai;
    const modelId = civitai && typeof civitai.modelId === 'number' ? civitai.modelId : undefined;
    const versionId = civitai && typeof civitai.id === 'number' ? civitai.id : undefined;
    if (modelId) {
        return `https://civitai.red/models/${modelId}` + (versionId ? `?modelVersionId=${versionId}` : '');
    }
    return undefined;
}

/**
 * 触发词提取。
 *
 * 实测 weilin 返回的是对象数组 `{word, count, civitai, metadata}`，
 * 而且混进大量「整句画面描述」这种噪音（count 普遍为 1）。
 * 这里只保留像触发词的东西：civitai 标记的排最前，其次是短词，最多取 6 个。
 */
function pickTrainedWords(raw: unknown): string[] {
    if (!Array.isArray(raw)) {
        return [];
    }
    const entries: Array<{ word: string; score: number }> = [];
    for (const item of raw) {
        let word = '';
        let isCivitai = false;
        if (typeof item === 'string') {
            word = item;
        } else if (item && typeof item === 'object') {
            const obj = item as Record<string, unknown>;
            word = typeof obj.word === 'string' ? obj.word : '';
            isCivitai = obj.civitai === true;
        }
        word = word.trim();
        // 超过 40 字符基本是描述句，不是触发词；带句号的也排除
        if (!word || word.length > 40 || /\.\s*$/.test(word)) {
            continue;
        }
        entries.push({ word, score: isCivitai ? 1000 : 0 });
    }
    return entries
        .sort((a, b) => b.score - a.score || a.word.length - b.word.length)
        .slice(0, 6)
        .map((e) => e.word);
}

/** 把相对图片地址补成绝对地址，并去重。 */
function normalizeImages(raw: unknown, base: string): Array<{ url?: string; type?: string; [k: string]: unknown }> {
    if (!Array.isArray(raw)) {
        return [];
    }
    const seen = new Set<string>();
    const out: Array<{ url?: string; type?: string; [k: string]: unknown }> = [];
    for (const item of raw) {
        if (!item || typeof item !== 'object') {
            continue;
        }
        const img = item as Record<string, unknown>;
        const url = typeof img.url === 'string' ? img.url.trim() : '';
        if (!url) {
            continue;
        }
        const abs = /^https?:\/\//i.test(url) ? url : `${base}${url.startsWith('/') ? '' : '/'}${url}`;
        if (seen.has(abs)) {
            continue;
        }
        seen.add(abs);
        out.push({ ...img, url: abs });
    }
    return out;
}

/** 把接口原始条目规范成 LoraInfo。 */
function normalizeLoraItem(item: Record<string, unknown>, base: string): LoraInfo {
    return {
        ...(item as unknown as LoraInfo),
        file: item.file as string,
        name: typeof item.name === 'string' ? item.name : undefined,
        images: normalizeImages(item.images, base),
        trainedWords: pickTrainedWords(item.trainedWords),
        civitaiUrl: pickCivitaiUrl(item),
    };
}

/** 归一化 base url：去掉结尾斜杠，补协议头。 */
export function normalizeBaseUrl(input: string): string {
    let url = (input ?? '').trim();
    if (!url) {
        return '';
    }
    if (!/^https?:\/\//i.test(url)) {
        url = 'http://' + url;
    }
    return url.replace(/\/+$/, '');
}

/** 带超时的 fetch，返回解析后的 JSON。 */
async function fetchJson<T>(url: string, timeoutMs = 10000, init?: RequestInit): Promise<T> {
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetch(url, { ...init, signal: controller.signal });
        if (!resp.ok) {
            throw new Error(`HTTP ${resp.status} ${resp.statusText}`);
        }
        return (await resp.json()) as T;
    } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
            throw new Error(`请求超时（${Math.round(timeoutMs / 1000)}s）`);
        }
        throw err;
    } finally {
        window.clearTimeout(timer);
    }
}

/** 连接测试结果。 */
export interface ConnectionResult {
    ok: boolean;
    version?: string;
    gpu?: string;
    message: string;
}

/** 测试 ComfyUI 连接：拉 /system_stats。 */
export async function testConnection(baseUrl: string): Promise<ConnectionResult> {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) {
        return { ok: false, message: '未填写 ComfyUI 地址' };
    }
    try {
        const data = await fetchJson<{
            system?: { comfyui_version?: string };
            devices?: Array<{ name?: string }>;
        }>(`${base}/system_stats`, 8000);
        const version = data?.system?.comfyui_version ?? '未知版本';
        const gpu = data?.devices?.[0]?.name ?? '';
        return { ok: true, version, gpu, message: `已连接 ComfyUI ${version}` };
    } catch (err) {
        const msg = (err as Error).message;
        // Failed to fetch / TypeError 通常是 WebView 跨域被拦：服务端未放行 CORS
        if (/Failed to fetch|Load failed|NetworkError/i.test(msg)) {
            return {
                ok: false,
                message: '连接失败：疑似跨域被拦。本地测试可给 ComfyUI 加 --enable-cors-header http://tauri.localhost；外部服务需其自行支持 CORS。',
            };
        }
        return { ok: false, message: `连接失败：${msg}` };
    }
}

/**
 * 拉取 `{status, data:[...]}` 结构的 lora 详情列表（weilin 与 rgthree 同构）。
 * 请求失败或无有效数据时返回 null，交给调用方继续降级。
 *
 * rgthree 对不存在的文件会返回 `data: [null]`，必须过滤掉空元素。
 */
async function fetchDetailLoraList(url: string, base: string, label: string): Promise<LoraInfo[] | null> {
    try {
        const data = await fetchJson<{ status?: number; data?: Array<Record<string, unknown> | null> }>(url, 15000);
        if (!Array.isArray(data?.data)) {
            return null;
        }
        const items = data.data.filter(
            (it): it is Record<string, unknown> => !!it && typeof it === 'object' && typeof it.file === 'string',
        );
        return items.length ? items.map((it) => normalizeLoraItem(it, base)) : null;
    } catch (err) {
        console.warn(`[scu] ${label} 拉取失败，继续降级:`, err);
        return null;
    }
}

/**
 * 拉取 lora 详情列表，按能力从强到弱降级：
 *   weilin loras/info → rgthree /rgthree/api/loras/info → 原生 /models/loras（只有文件名）
 * 返回统一结构，至少保证 file 字段可用。
 */
export async function fetchLoraList(baseUrl: string): Promise<LoraInfo[]> {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) {
        throw new Error('未填写 ComfyUI 地址');
    }

    const weilin = await fetchDetailLoraList(
        `${base}/weilin/prompt_ui/api/lorainfo/api/loras/info`,
        base,
        'weilin loras/info',
    );
    if (weilin) {
        return weilin;
    }

    const rgthree = await fetchDetailLoraList(`${base}/rgthree/api/loras/info`, base, 'rgthree loras/info');
    if (rgthree) {
        return rgthree;
    }

    const names = await fetchJson<string[]>(`${base}/models/loras`, 15000);
    if (!Array.isArray(names)) {
        throw new Error('/models/loras 返回格式异常');
    }
    return names.map((file) => ({ file }));
}

/** object_info 的单个节点定义（只声明用得到的字段）。 */
export interface NodeDef {
    input?: { required?: Record<string, unknown>; optional?: Record<string, unknown> };
    output?: string[];
    name?: string;
    display_name?: string;
    [k: string]: unknown;
}

/** 拉取全部节点定义。 */
export async function fetchObjectInfo(baseUrl: string): Promise<Record<string, NodeDef>> {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) {
        throw new Error('未填写 ComfyUI 地址');
    }
    return fetchJson<Record<string, NodeDef>>(`${base}/object_info`, 20000);
}

/** POST /prompt 的返回。 */
export interface QueuePromptResult {
    prompt_id: string;
    number?: number;
    node_errors?: Record<string, unknown>;
}

/**
 * 提交一次生成任务。
 * @param clientId 稳定的客户端 id，用于区分来源
 */
export async function queuePrompt(
    baseUrl: string,
    workflow: Record<string, unknown>,
    clientId: string,
): Promise<QueuePromptResult> {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) {
        throw new Error('未填写 ComfyUI 地址');
    }
    const resp = await fetch(`${base}/prompt`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prompt: workflow, client_id: clientId }),
    });
    if (!resp.ok) {
        // ComfyUI 校验失败时返回 400 + 详细错误体，尽量透出来
        let detail = `HTTP ${resp.status} ${resp.statusText}`;
        try {
            const errBody = (await resp.json()) as { error?: { message?: string }; node_errors?: unknown };
            if (errBody?.error?.message) {
                detail += `：${errBody.error.message}`;
            }
            if (errBody?.node_errors && Object.keys(errBody.node_errors).length) {
                detail += `（节点错误：${JSON.stringify(errBody.node_errors).slice(0, 300)}）`;
            }
        } catch {
            // 错误体不是 json，保留状态码即可
        }
        throw new Error(detail);
    }
    const data = (await resp.json()) as QueuePromptResult;
    if (!data?.prompt_id) {
        throw new Error('提交成功但未返回 prompt_id');
    }
    return data;
}

/** 出图结果里的单张图片描述。 */
export interface ComfyImageRef {
    filename: string;
    subfolder: string;
    type: string;
}

/** /history/{id} 里单个任务的输出。 */
export interface HistoryEntry {
    outputs?: Record<string, { images?: ComfyImageRef[]; [k: string]: unknown }>;
    status?: { completed?: boolean; status_str?: string; messages?: unknown };
}

/**
 * 从 history 的 status.messages 里挖出真实错误原因。
 *
 * ComfyUI 把执行期异常放在 `["execution_error", {exception_message, node_type, ...}]` 里，
 * 只报「执行失败」而不带这段信息的话，用户根本不知道是哪个节点、错在哪。
 */
export function extractFailureReason(entry: HistoryEntry): string {
    const msgs = entry.status?.messages;
    if (!Array.isArray(msgs)) {
        return '';
    }
    for (const msg of msgs) {
        if (!Array.isArray(msg) || msg[0] !== 'execution_error') {
            continue;
        }
        const info = msg[1] as Record<string, unknown> | undefined;
        if (!info) {
            continue;
        }
        const raw = typeof info.exception_message === 'string' ? info.exception_message.trim() : '';
        const nodeType = typeof info.node_type === 'string' ? info.node_type : '';
        // exception_message 常带结尾换行，去掉
        const clean = raw.replace(/\s+$/, '');
        if (clean && nodeType) {
            return `${clean}（节点：${nodeType}）`;
        }
        if (clean) {
            return clean;
        }
        if (nodeType) {
            return `节点 ${nodeType} 执行失败`;
        }
    }
    return '';
}

/**
 * 查询某个 prompt 是否还在 ComfyUI 队列里（运行中或排队中）。
 *
 * 这是判断「执行失败」的关键：ComfyUI 有时把执行失败记成 status=success，
 * 但任务已经不在队列里且没有任何图片输出。只看「还在不在队列」比看 status 可靠。
 */
export async function isPromptStillQueued(baseUrl: string, promptId: string): Promise<boolean> {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) {
        throw new Error('未填写 ComfyUI 地址');
    }
    const data = await fetchJson<{ queue_running?: unknown[]; queue_pending?: unknown[] }>(`${base}/queue`, 10000);
    const hit = (list?: unknown[]): boolean =>
        Array.isArray(list) && list.some((item) => Array.isArray(item) && item[1] === promptId);
    return hit(data?.queue_running) || hit(data?.queue_pending);
}

/**
 * 查询任务历史。返回 null 表示还没出结果（继续等）。
 */
export async function fetchHistory(baseUrl: string, promptId: string): Promise<HistoryEntry | null> {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) {
        throw new Error('未填写 ComfyUI 地址');
    }
    const data = await fetchJson<Record<string, HistoryEntry>>(`${base}/history/${encodeURIComponent(promptId)}`, 10000);
    const entry = data?.[promptId];
    return entry ?? null;
}

/** 从历史条目里取第一张图。 */
export function pickFirstImage(entry: HistoryEntry): ComfyImageRef | null {
    for (const out of Object.values(entry.outputs ?? {})) {
        if (out?.images?.length) {
            return out.images[0];
        }
    }
    return null;
}

/** 打断 ComfyUI 当前正在执行的任务。 */
export async function interruptCurrent(baseUrl: string): Promise<void> {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) {
        throw new Error('未填写 ComfyUI 地址');
    }
    const resp = await fetch(`${base}/interrupt`, { method: 'POST' });
    if (!resp.ok) {
        throw new Error(`打断失败 HTTP ${resp.status}`);
    }
}

/** GET /view 拉图片二进制。 */
export async function fetchView(baseUrl: string, img: ComfyImageRef, timeoutMs = 30000): Promise<Blob> {
    const base = normalizeBaseUrl(baseUrl);
    if (!base) {
        throw new Error('未填写 ComfyUI 地址');
    }
    const qs = new URLSearchParams({
        filename: img.filename,
        subfolder: img.subfolder ?? '',
        type: img.type ?? 'output',
    });
    const controller = new AbortController();
    const timer = window.setTimeout(() => controller.abort(), timeoutMs);
    try {
        const resp = await fetch(`${base}/view?${qs.toString()}`, { signal: controller.signal });
        if (!resp.ok) {
            throw new Error(`拉取图片失败 HTTP ${resp.status}`);
        }
        return await resp.blob();
    } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
            throw new Error(`拉取图片超时（${Math.round(timeoutMs / 1000)}s）`);
        }
        throw err;
    } finally {
        window.clearTimeout(timer);
    }
}

/** 可用资源目录（模型 / vae / 文本编码器 / 采样器 / 调度器），供工作流参数页复制用。 */
export interface ModelCatalog {
    /** 主模型（ckpt / unet 文件名）。 */
    checkpoints: string[];
    /** VAE 文件名。 */
    vae: string[];
    /** 文本编码器（CLIP / T5 等）。 */
    clip: string[];
    /** 采样器名（KSampler.sampler_name 枚举）。 */
    samplers: string[];
    /** 调度器名（KSampler.scheduler 枚举）。 */
    schedulers: string[];
    /** 拉取时间戳（毫秒），用于显示「何时刷新」。 */
    updatedAt: number;
}

/**
 * 从 object_info 的一个节点定义里取某个输入字段的枚举候选值。
 * ComfyUI 的枚举输入结构是 `[["a","b"], {..}]`，第一个元素是字符串数组。
 */
function pickEnum(node: NodeDef | undefined, key: string): string[] {
    const spec = node?.input?.required?.[key] ?? node?.input?.optional?.[key];
    if (!Array.isArray(spec)) {
        return [];
    }
    const first = spec[0];
    if (!Array.isArray(first)) {
        return [];
    }
    return first.filter((v): v is string => typeof v === 'string');
}

/**
 * 合并多个节点里同一字段的枚举候选（去重，保持首次出现顺序）。
 * 不同加载器（如 CheckpointLoaderSimple / UNETLoader）都可能有同名候选。
 */
function mergeEnums(nodes: Record<string, NodeDef>, classTypes: string[], key: string): string[] {
    const seen = new Set<string>();
    const out: string[] = [];
    for (const ct of classTypes) {
        for (const v of pickEnum(nodes[ct], key)) {
            if (!seen.has(v)) {
                seen.add(v);
                out.push(v);
            }
        }
    }
    return out;
}

/**
 * 从 /object_info 提取可用模型/vae/编码器/采样器目录。
 * 拉取失败由调用方 catch；这里只做提取。
 */
export async function fetchModelCatalog(baseUrl: string): Promise<ModelCatalog> {
    const info = await fetchObjectInfo(baseUrl);
    const checkpoints = mergeEnums(
        info,
        ['CheckpointLoaderSimple', 'CheckpointLoader', 'ImageOnlyCheckpointLoader'],
        'ckpt_name',
    );
    for (const v of mergeEnums(info, ['UNETLoader'], 'unet_name')) {
        if (!checkpoints.includes(v)) {
            checkpoints.push(v);
        }
    }
    return {
        checkpoints,
        vae: mergeEnums(info, ['VAELoader'], 'vae_name'),
        clip: mergeEnums(info, ['CLIPLoader', 'DualCLIPLoader', 'CLIPLoaderGGUF'], 'clip_name'),
        samplers: mergeEnums(info, ['KSampler', 'KSamplerAdvanced', 'SamplerCustom'], 'sampler_name'),
        schedulers: mergeEnums(info, ['KSampler', 'KSamplerAdvanced'], 'scheduler'),
        updatedAt: Date.now(),
    };
}

