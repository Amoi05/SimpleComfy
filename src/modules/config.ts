/**
 * 插件配置存取。
 *
 * 轻量配置存 extensionSettings['SimpleComfy']（随酒馆 settings.json 持久化）；
 * 工作流定义（WorkflowConfig[]）存 TauriTavern 的 extension.store kv（见 store.ts），
 * 内存里缓存一份供同步读取，任何改动先改缓存再异步落盘。
 * 结构随功能推进按需扩展；测试阶段不保证旧结构兼容（见 AGENTS.md）。
 */

import { ctx } from './st';
import { isLoraNodeClass } from './workflow-params';
import { loadWorkflows as storeLoadWorkflows, saveWorkflows as storeSaveWorkflows } from './store';

/** 在工作流里查找 lora 加载节点 id（weilin Lora堆 或 rgthree Power Lora Loader）。 */
function findLoraNodeId(workflow: Record<string, unknown>): string | undefined {
    for (const [id, node] of Object.entries(workflow)) {
        if (isLoraNodeClass((node as { class_type?: string })?.class_type)) {
            return id;
        }
    }
    return undefined;
}

/** 导入的一份工作流配置。 */
export interface WorkflowConfig {
    /** 用户命名。 */
    name: string;
    /** ComfyUI api 格式的完整 json（对象形式，运行时序列化）。 */
    workflow: Record<string, unknown>;
    /** 该工作流里 lora 加载节点的 id（weilin Lora堆 或 rgthree Power Lora Loader）；为空表示没有。 */
    loraStackNodeId?: string;
    /** 需要每次生成时随机化的输入：{ "节点id": ["seed", ...] }。 */
    randomizeKeys?: Record<string, string[]>;
}

/** 正文里「还没出图」的提示词卡片外观。 */
export type PromptCardStyle = 'full' | 'compact' | 'button';

/** 图库格子右下角的按钮模式。 */
export type GalleryActionBtn = 'none' | 'delete' | 'download';

/** 插件全局配置。 */
export interface ScuSettings {
    /** ComfyUI 地址。 */
    baseUrl: string;
    /** 存 png 备份：true=额外存一份原始 png（加载仍用 webp）；false=只存 webp。 */
    saveOriginal: boolean;
    /** 并发生成数，默认 1。 */
    concurrency: number;
    /** 单次生成最长等待秒数，默认 300（5 分钟）；0 = 一直等待（除非执行失败/用户打断/连续连不上）。 */
    timeoutSec: number;
    /** 默认生图宽（占位符 {{width}} 的兜底值）。 */
    defaultWidth: number;
    /** 默认生图高（占位符 {{height}} 的兜底值）。 */
    defaultHeight: number;
    /** 图库删除前是否弹确认框，默认 true。 */
    confirmDelete: boolean;
    /** 图库每张图右下角显示的按钮：none=不显示，delete=删除按钮，download=下载按钮。 */
    galleryActionBtn: GalleryActionBtn;
    /** 图库格子右上角是否显示收藏（星标）按钮，默认 true。 */
    showFavBtn: boolean;
    /** 删除正文中提示词时是否弹确认框，默认 true。 */
    confirmDeletePrompt: boolean;
    /** 下载图片时是否连带下载提示词 md，默认 false（不勾选只下图片本体）。 */
    downloadMetaMd: boolean;
    /** 正文提示词卡片外观，默认 full（提示词全显示）。 */
    promptCardStyle: PromptCardStyle;
    /** 正文嵌入图片最大显示高度（px），默认 600。 */
    embedMaxHeight: number;
    /**
     * 生成后自动折叠（只留一条细线），默认 false。
     * 只在「从生图卡片长成图」这一次折叠；已经出过图的槽位重生成不折叠。
     */
    collapseAfterGen: boolean;
    /** 当前选中的工作流配置名。 */
    activeWorkflow?: string;
}

const NAMESPACE = 'SimpleComfy';

/** 插件版本，构建时由 webpack 从 manifest.json 注入（alpha 发布为 -alpha.<sha> 后缀），显示在设置面板标签栏右侧。 */
declare const __SCU_VERSION__: string;
export const PLUGIN_VERSION = __SCU_VERSION__;

/** 工作流定义的内存缓存（启动时从 store 载入；null 表示还没载入）。 */
let workflowsCache: WorkflowConfig[] | null = null;

/** 缓存是否已从 store 载入过。 */
let workflowsLoaded = false;

function defaults(): ScuSettings {
    return {
        baseUrl: 'http://127.0.0.1:8188',
        saveOriginal: false,
        concurrency: 1,
        timeoutSec: 300,
        defaultWidth: 1024,
        defaultHeight: 1024,
        confirmDelete: true,
        galleryActionBtn: 'delete',
        showFavBtn: true,
        confirmDeletePrompt: true,
        downloadMetaMd: false,
        promptCardStyle: 'full',
        embedMaxHeight: 600,
        collapseAfterGen: false,
    };
}

/** 读取插件轻量配置；缺失字段用默认值补齐。任何异常返回默认值。 */
export function getSettings(): ScuSettings {
    const d = defaults();
    try {
        const ext = ctx()?.extensionSettings as Record<string, unknown> | undefined;
        const raw = ext?.[NAMESPACE] as Partial<ScuSettings> | undefined;
        if (!raw) {
            return d;
        }
        return {
            baseUrl: typeof raw.baseUrl === 'string' ? raw.baseUrl : d.baseUrl,
            saveOriginal: typeof raw.saveOriginal === 'boolean' ? raw.saveOriginal : d.saveOriginal,
            concurrency: typeof raw.concurrency === 'number' && raw.concurrency >= 1 ? raw.concurrency : d.concurrency,
            // 0 是合法值（一直等待），只拒绝负数
            timeoutSec: typeof raw.timeoutSec === 'number' && raw.timeoutSec >= 0 ? raw.timeoutSec : d.timeoutSec,
            defaultWidth: typeof raw.defaultWidth === 'number' && raw.defaultWidth > 0 ? raw.defaultWidth : d.defaultWidth,
            defaultHeight: typeof raw.defaultHeight === 'number' && raw.defaultHeight > 0 ? raw.defaultHeight : d.defaultHeight,
            confirmDelete: typeof raw.confirmDelete === 'boolean' ? raw.confirmDelete : d.confirmDelete,
            galleryActionBtn:
                raw.galleryActionBtn === 'none' || raw.galleryActionBtn === 'download' || raw.galleryActionBtn === 'delete'
                    ? raw.galleryActionBtn
                    : d.galleryActionBtn,
            showFavBtn: typeof raw.showFavBtn === 'boolean' ? raw.showFavBtn : d.showFavBtn,
            confirmDeletePrompt: typeof raw.confirmDeletePrompt === 'boolean' ? raw.confirmDeletePrompt : d.confirmDeletePrompt,
            downloadMetaMd: typeof raw.downloadMetaMd === 'boolean' ? raw.downloadMetaMd : d.downloadMetaMd,
            promptCardStyle:
                raw.promptCardStyle === 'compact' || raw.promptCardStyle === 'button' || raw.promptCardStyle === 'full'
                    ? raw.promptCardStyle
                    : d.promptCardStyle,
            embedMaxHeight:
                typeof raw.embedMaxHeight === 'number' && raw.embedMaxHeight > 0
                    ? // 旧值单位是 vh（几十），换算成 px 避免改单位后图片被压得很小
                      raw.embedMaxHeight < 50 ? raw.embedMaxHeight * 10 : raw.embedMaxHeight
                    : d.embedMaxHeight,
            collapseAfterGen: typeof raw.collapseAfterGen === 'boolean' ? raw.collapseAfterGen : d.collapseAfterGen,
            activeWorkflow: typeof raw.activeWorkflow === 'string' ? raw.activeWorkflow : d.activeWorkflow,
        };
    } catch (err) {
        console.warn('[scu] 读取配置失败，使用默认值:', err);
        return d;
    }
}

/** 写回插件轻量配置并触发保存。失败只记日志。 */
export function saveSettings(next: ScuSettings): void {
    try {
        const c = ctx();
        if (!c) {
            throw new Error('上下文不可用');
        }
        const ext = c.extensionSettings as Record<string, unknown>;
        // 轻量配置里不再包含 workflows；避免旧对象里残留的大数组又被写回 settings.json
        const { ...light } = next as ScuSettings & { workflows?: unknown };
        delete (light as { workflows?: unknown }).workflows;
        ext[NAMESPACE] = light;
        c.saveSettingsDebounced?.();
    } catch (err) {
        console.error('[scu] 保存配置失败:', err);
    }
}

/**
 * 启动时载入工作流：优先读 store；store 里没有时，若 settings.json 里还有旧 workflows 就做一次性迁移。
 * 只执行一次，之后重复调用直接返回缓存。
 */
export async function ensureWorkflowsLoaded(): Promise<void> {
    if (workflowsLoaded) {
        return;
    }
    workflowsLoaded = true;
    try {
        const fromStore = await storeLoadWorkflows();
        if (Array.isArray(fromStore)) {
            workflowsCache = fromStore as WorkflowConfig[];
            return;
        }
        // store 里没有 → 检查 settings.json 旧数据做迁移
        const ext = ctx()?.extensionSettings as Record<string, unknown> | undefined;
        const raw = ext?.[NAMESPACE] as { workflows?: unknown } | undefined;
        const legacy = raw && Array.isArray(raw.workflows) ? (raw.workflows as WorkflowConfig[]) : null;
        workflowsCache = legacy ?? [];
        if (legacy) {
            await storeSaveWorkflows(legacy);
            // 迁移完把 settings.json 里的大数组清掉
            if (raw) {
                delete raw.workflows;
                ctx()?.saveSettingsDebounced?.();
            }
            console.log(`[scu] 已将 ${legacy.length} 个工作流从 settings.json 迁移到 kv`);
        }
    } catch (err) {
        console.warn('[scu] 载入工作流失败，使用空列表:', err);
        workflowsCache = [];
    }
}

/** 取当前工作流列表（同步读内存缓存）。未载入时返回空数组。 */
export function getWorkflows(): WorkflowConfig[] {
    return workflowsCache ?? [];
}

/** 写回工作流列表：先更新内存缓存，再异步落盘到 store。 */
export function persistWorkflows(list: WorkflowConfig[]): void {
    workflowsCache = list;
    void storeSaveWorkflows(list).catch((err) => console.error('[scu] 保存工作流失败:', err));
}

/** 取当前选中的工作流配置；没有返回 null。 */
export function getActiveWorkflow(settings: ScuSettings): WorkflowConfig | null {
    if (!settings.activeWorkflow) {
        return null;
    }
    const wf = getWorkflows().find((w) => w.name === settings.activeWorkflow) ?? null;
    if (wf && !wf.loraStackNodeId) {
        // 旧配置里可能没记录节点 id（如当时未识别到 rgthree 节点），这里补齐
        const id = findLoraNodeId(wf.workflow);
        if (id) {
            wf.loraStackNodeId = id;
        }
    }
    return wf;
}
