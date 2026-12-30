/**
 * 设置面板：从魔棒菜单点开后弹出的浮动窗口。
 *
 * 面板内容随阶段推进扩展：
 *   阶段 1（本文件）：ComfyUI 地址 / 连接测试 / 存储格式 / 并发 / 工作流上传与选择
 *   阶段 2：lora 列表与调参（见 lora-ui.ts，由本面板按钮打开）
 *
 * 纯 DOM 构建，样式全部限定在 .scu-panel 作用域内（见 style.css），不污染酒馆全局。
 */

import { refreshCardStyles } from './chat-render';
import { normalizeBaseUrl, testConnection } from './comfy-api';
import { getSettings, getWorkflows, persistWorkflows, saveSettings, type ScuSettings, type WorkflowConfig } from './config';
import { refreshGallery, setGallerySwitchHook } from './gallery-ui';
import { getQueueSnapshot, subscribe as subscribeQueue } from './generation';
import { handleQueueAction } from './queue-ui';
import { renderPanel, setActiveTab, getActiveTab, parseSizeText, toggleLoraInline } from './panel-render';
import { openWorkflowPanel } from './workflow-panel';
import { isLoraNodeClass } from './workflow-params';
import { bindNumberWheel } from './number-wheel';

/** 内嵌模式（挂进 backgrounds 抽屉）的面板元素，refresh 时同步刷新。 */
let embeddedPanel: HTMLElement | null = null;

function collectBaseSettings(): ScuSettings {
    const settings = getSettings();
    const panel = embeddedPanel;
    if (!panel) {
        return settings;
    }
    const baseInput = panel.querySelector('[data-scu-setting="baseUrl"]') as HTMLInputElement | null;
    const concInput = panel.querySelector('[data-scu-setting="concurrency"]') as HTMLInputElement | null;
    const timeoutInput = panel.querySelector('[data-scu-setting="timeoutSec"]') as HTMLInputElement | null;
    const sizeInput = panel.querySelector('[data-scu-setting="defaultSize"]') as HTMLInputElement | null;
    const fmt = panel.querySelector('input[name="scu-savefmt"]:checked') as HTMLInputElement | null;
    if (baseInput) {
        settings.baseUrl = baseInput.value.trim();
    }
    if (concInput) {
        const n = parseInt(concInput.value, 10);
        settings.concurrency = Number.isFinite(n) && n >= 1 ? n : 1;
    }
    if (timeoutInput) {
        const n = parseInt(timeoutInput.value, 10);
        // 0 = 一直等待，是合法值；只拒绝负数/非法
        if (Number.isFinite(n) && n >= 0) {
            settings.timeoutSec = n;
        }
    }
    if (sizeInput) {
        const size = parseSizeText(sizeInput.value);
        if (size) {
            settings.defaultWidth = size.width;
            settings.defaultHeight = size.height;
        } else if (!sizeInput.value.trim()) {
            settings.defaultWidth = 1024;
            settings.defaultHeight = 1024;
        }
    }
    const cardInput = panel.querySelector('input[name="scu-cardstyle"]:checked') as HTMLInputElement | null;
    if (cardInput) {
        const v = cardInput.value;
        if (v === 'full' || v === 'compact' || v === 'button') {
            settings.promptCardStyle = v;
        }
    }
    const heightInput = panel.querySelector('[data-scu-setting="embedMaxHeight"]') as HTMLInputElement | null;
    if (heightInput) {
        const n = parseInt(heightInput.value, 10);
        if (Number.isFinite(n) && n > 0) {
            settings.embedMaxHeight = n;
        }
    }
    if (fmt) {
        settings.saveOriginal = fmt.value === 'origin';
    }
    const collapseChk = panel.querySelector('[data-scu-setting="collapseAfterGen"]') as HTMLInputElement | null;
    if (collapseChk) {
        settings.collapseAfterGen = collapseChk.checked;
    }
    const confirmPromptChk = panel.querySelector('[data-scu-setting="confirmDeletePrompt"]') as HTMLInputElement | null;
    if (confirmPromptChk) {
        settings.confirmDeletePrompt = confirmPromptChk.checked;
    }
    const downloadMdChk = panel.querySelector('[data-scu-setting="downloadMetaMd"]') as HTMLInputElement | null;
    if (downloadMdChk) {
        settings.downloadMetaMd = downloadMdChk.checked;
    }
    return settings;
}

/**
 * 校验导入的工作流是否为 ComfyUI **api 格式**（POST /prompt 可直接提交的结构）。
 *
 * api 格式：顶层直接是 `{ "nodeId": { class_type, inputs } }`
 * UI 格式：顶层含 nodes/links/last_node_id 等编辑器字段，节点在 nodes 数组里
 *
 * 返回 null 表示是合法 api 格式，否则返回拒绝原因。
 */
function validateApiWorkflow(obj: unknown): string | null {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
        return '不是有效的 json 对象';
    }
    const wf = obj as Record<string, unknown>;
    // UI 格式特征字段
    if (Array.isArray(wf.nodes) || Array.isArray(wf.links) || 'last_node_id' in wf) {
        return '这是 ComfyUI 的 UI 格式工作流。请用「导出(API)」得到 api 格式再导入';
    }
    const entries = Object.entries(wf);
    if (entries.length === 0) {
        return '工作流内容为空';
    }
    // 每个值都应是带 class_type 的节点对象
    const nodeCount = entries.filter(([, v]) => v && typeof v === 'object' && typeof (v as { class_type?: unknown }).class_type === 'string').length;
    if (nodeCount === 0) {
        return '未找到任何节点定义（缺少 class_type 字段）';
    }
    if (nodeCount !== entries.length) {
        return `结构不完整：${entries.length} 个顶层项中只有 ${nodeCount} 个是节点`;
    }
    return null;
}

/** 在 api 格式工作流中查找 lora 加载节点（weilin 的 Lora堆 或 rgthree 的 Power Lora Loader）。 */
function findLoraStackNodeId(workflow: Record<string, unknown>): string | undefined {
    for (const [id, node] of Object.entries(workflow)) {
        const ct = (node as { class_type?: string })?.class_type;
        if (isLoraNodeClass(ct)) {
            return id;
        }
    }
    return undefined;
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

/** 处理已导入的工作流 json：读取、命名、存入配置。 */
function handleWorkflowFile(file: File): void {
    const reader = new FileReader();
    reader.onload = () => {
        try {
            const text = String(reader.result ?? '');
            const workflow = JSON.parse(text) as Record<string, unknown>;

            // 只接受 api 格式；UI 格式等直接报错，不写入配置
            const reason = validateApiWorkflow(workflow);
            if (reason) {
                console.warn('[scu] 拒绝导入工作流:', reason);
                toast(`导入失败：${reason}`, true);
                return;
            }

            const baseName = file.name.replace(/\.json$/i, '') || '未命名工作流';
            const settings = collectBaseSettings();
            const list = getWorkflows();

            // 检测工作流里是否存在 lora 加载节点，自动记录其 id
            const loraStackId = findLoraStackNodeId(workflow);

            let name = baseName;
            let i = 2;
            while (list.some((w) => w.name === name)) {
                name = `${baseName} (${i++})`;
            }
            const cfg: WorkflowConfig = {
                name,
                workflow,
                loraStackNodeId: loraStackId,
            };
            list.push(cfg);
            persistWorkflows(list);
            settings.activeWorkflow = name;
            saveSettings(settings);
            refresh();
            toast(`已导入工作流：${name}${loraStackId ? '' : '（未找到 Lora 加载节点）'}`);
        } catch (err) {
            console.error('[scu] 解析工作流失败:', err);
            toast('工作流解析失败，请在ComfyUI选择 api 格式导出！', true);
        }
    };
    reader.onerror = () => {
        toast('读取文件失败', true);
    };
    reader.readAsText(file);
}

/** 把当前工作流的 api json 存成本地文件（文件名 = 工作流名）。 */
function exportWorkflow(cfg: WorkflowConfig): void {
    const safeName = cfg.name.replace(/[\\/:*?"<>|]/g, '_').trim() || 'workflow';
    const text = JSON.stringify(cfg.workflow, null, 2);
    const blob = new Blob([text], { type: 'application/json' });
    const url = URL.createObjectURL(blob);
    try {
        const a = document.createElement('a');
        a.href = url;
        a.download = `${safeName}.json`;
        document.body.appendChild(a);
        a.click();
        a.remove();
    } finally {
        // 立刻 revoke 会让下载中断，延迟释放
        window.setTimeout(() => URL.revokeObjectURL(url), 10000);
    }
    toast(`已导出工作流：${safeName}.json`);
}

/** 重新渲染面板（内嵌在 backgrounds 抽屉里）。 */
function refresh(): void {
    if (embeddedPanel && document.body.contains(embeddedPanel)) {
        renderPanel(embeddedPanel, getSettings());
        // 重建后 tab 节点是新的，补一次状态（徽标 / 红点）
        updateQueueTabDot();
        updateQueueBadge();
    }
}

/** 更新「背景」图标右下角的队列徽标（排队 + 生成 的总和）。 */
function updateQueueBadge(): void {
    const icon = document.querySelector<HTMLElement>('#backgrounds-drawer-toggle .drawer-icon');
    if (!icon) {
        return;
    }
    const { queued, running } = getQueueSnapshot();
    const count = queued + running;
    let badge = icon.querySelector<HTMLElement>('.scu-bg-badge');
    if (count <= 0) {
        if (badge) {
            badge.remove();
            icon.classList.remove('scu-has-badge');
        }
        return;
    }
    if (!badge) {
        badge = document.createElement('span');
        badge.className = 'scu-bg-badge';
        icon.classList.add('scu-has-badge');
        icon.appendChild(badge);
    }
    badge.textContent = count > 99 ? '99+' : String(count);
}

/**
 * 更新「排队」标签右下角的小红点：只要还有排队/生成中的任务就显示。
 * tab 会随面板重建，所以队列变化和每次 renderPanel 后都要调一次。
 */
function updateQueueTabDot(): void {
    const tab = document.querySelector<HTMLElement>('.scu-tab[data-scu-tab="queue"]');
    if (!tab) {
        return;
    }
    const { queued, running } = getQueueSnapshot();
    tab.classList.toggle('scu-tab-has-dot', queued + running > 0);
}

/** 队列订阅（全局只订阅一次，用于实时刷新「背景」按钮徽标）。 */
let queueSubscribed = false;

/** 事件委托：处理面板内所有点击与配置变更。 */
function bindEvents(panel: HTMLElement, onSwitchBg?: () => void): void {
    bindNumberWheel(panel);
    panel.addEventListener('click', (e) => {
        const target = (e.target as HTMLElement).closest<HTMLElement>('[data-scu-action]');
        if (!target) {
            return;
        }
        const action = target.dataset.scuAction;

        if (action === 'switch-bg') {
            onSwitchBg?.();
            return;
        }
        if (action === 'switch-tab') {
            const tab = target.dataset.scuTab || 'workflow';
            // 重复点当前已激活的 tab：不重建面板，否则会把图库整块清空重扫重读缩略图
            if (tab === getActiveTab()) {
                return;
            }
            setActiveTab(tab);
            refresh();
            return;
        }
        if (handleQueueAction(action, target)) {
            return;
        }
        if (action === 'toggle-lora-inline') {
            toggleLoraInline();
            refresh();
            return;
        }
        if (action === 'gallery-refresh') {
            refreshGallery();
            return;
        }
        if (action === 'gallery-confirm-toggle') {
            return;
        }
        if (action === 'test-conn') {
            const settings = collectBaseSettings();
            saveSettings(settings);
            const statusEl = panel.querySelector('[data-scu-role="conn-status"]') as HTMLElement | null;
            if (statusEl) {
                statusEl.textContent = '连接中…';
                statusEl.className = 'scu-hint';
            }
            void testConnection(settings.baseUrl).then((res) => {
                if (statusEl) {
                    statusEl.textContent = res.message;
                    statusEl.className = `scu-hint ${res.ok ? 'scu-ok' : 'scu-err'}`;
                }
            });
            return;
        }
        if (action === 'upload-workflow') {
            const input = panel.querySelector('[data-scu-role="workflow-file"]') as HTMLInputElement | null;
            input?.click();
            return;
        }
        if (action === 'export-workflow') {
            const settings = collectBaseSettings();
            const cfg = getWorkflows().find((w) => w.name === settings.activeWorkflow);
            if (!cfg) {
                toast('没有可导出的工作流', true);
                return;
            }
            exportWorkflow(cfg);
            return;
        }
        if (action === 'open-params') {
            const settings = collectBaseSettings();
            saveSettings(settings);
            if (!settings.activeWorkflow) {
                toast('请先导入并选择工作流', true);
                return;
            }
            openWorkflowPanel(settings, () => refresh());
            return;
        }
        if (action === 'rename-workflow') {
            const settings = collectBaseSettings();
            const list = getWorkflows();
            const cfg = list.find((w) => w.name === settings.activeWorkflow);
            if (!cfg) {
                return;
            }
            const raw = window.prompt('新名称', cfg.name);
            if (raw === null) {
                return;
            }
            const newName = raw.trim();
            if (!newName) {
                toast('名称不能为空', true);
                return;
            }
            if (newName === cfg.name) {
                return;
            }
            if (list.some((w) => w.name === newName)) {
                toast(`已有同名工作流：${newName}`, true);
                return;
            }
            const oldName = cfg.name;
            cfg.name = newName;
            persistWorkflows(list);
            if (settings.activeWorkflow === oldName) {
                settings.activeWorkflow = newName;
            }
            saveSettings(settings);
            refresh();
            toast(`已改名为 ${newName}`);
            return;
        }
        if (action === 'duplicate-workflow') {
            const settings = collectBaseSettings();
            const list = getWorkflows();
            const cfg = list.find((w) => w.name === settings.activeWorkflow);
            if (!cfg) {
                return;
            }
            const copy = JSON.parse(JSON.stringify(cfg)) as WorkflowConfig;
            let name = `${cfg.name}(2)`;
            let i = 3;
            while (list.some((w) => w.name === name)) {
                name = `${cfg.name}(${i++})`;
            }
            copy.name = name;
            list.push(copy);
            persistWorkflows(list);
            settings.activeWorkflow = name;
            saveSettings(settings);
            refresh();
            toast(`已复制为 ${name}`);
            return;
        }
        if (action === 'delete-workflow') {
            const settings = collectBaseSettings();
            const list = getWorkflows();
            const name = settings.activeWorkflow;
            const idx = list.findIndex((w) => w.name === name);
            if (idx < 0) {
                return;
            }
            if (!window.confirm(`确定删除工作流「${name}」？此操作不可撤销。`)) {
                return;
            }
            list.splice(idx, 1);
            persistWorkflows(list);
            settings.activeWorkflow = list[0]?.name;
            saveSettings(settings);
            refresh();
            toast(`已删除 ${name}`);
            return;
        }
    });

    panel.addEventListener('change', (e) => {
        const input = e.target as HTMLInputElement;
        if (input.dataset.scuRole === 'workflow-file') {
            const file = input.files?.[0];
            if (file) {
                handleWorkflowFile(file);
            }
            input.value = '';
            return;
        }
        if (input.dataset.scuSetting === 'activeWorkflow') {
            const settings = collectBaseSettings();
            settings.activeWorkflow = input.value || undefined;
            saveSettings(settings);
            refresh();
            return;
        }
        if (input.dataset.scuSetting === 'saveOriginal' && input.type === 'radio') {
            saveSettings(collectBaseSettings());
            return;
        }
        if (input.dataset.scuSetting === 'confirmDelete') {
            const settings = getSettings();
            settings.confirmDelete = (input as HTMLInputElement).checked;
            saveSettings(settings);
            return;
        }
        if (input.dataset.scuSetting === 'promptCardStyle') {
            saveSettings(collectBaseSettings());
            refreshCardStyles();
            return;
        }
        if (input.dataset.scuSetting === 'collapseAfterGen') {
            saveSettings(collectBaseSettings());
            return;
        }
        if (input.dataset.scuSetting === 'confirmDeletePrompt') {
            saveSettings(collectBaseSettings());
            return;
        }
        if (input.dataset.scuSetting === 'downloadMetaMd') {
            saveSettings(collectBaseSettings());
            return;
        }
        if (input.dataset.scuSetting === 'baseUrl' || input.dataset.scuSetting === 'concurrency' || input.dataset.scuSetting === 'timeoutSec' || input.dataset.scuSetting === 'defaultSize' || input.dataset.scuSetting === 'embedMaxHeight') {
            saveSettings(collectBaseSettings());
            refreshCardStyles();
        }
    });
}

/**
 * 内嵌到外部容器（backgrounds 抽屉）渲染设置面板。
 * 首次调用创建 .scu-panel 并绑定事件；重复调用只刷新内容。
 * @param container 承载面板的容器
 * @param onSwitchBg 点标签栏「背景」按钮时切到背景视图
 */
export function mountEmbedded(container: HTMLElement, onSwitchBg: () => void): void {
    let panel = container.querySelector('.scu-panel') as HTMLElement | null;
    if (!panel) {
        panel = document.createElement('div');
        panel.className = 'scu-panel scu-panel-embedded';
        renderPanel(panel, getSettings());
        bindEvents(panel, onSwitchBg);
        container.appendChild(panel);
    } else {
        renderPanel(panel, getSettings());
    }
    embeddedPanel = panel;
    updateQueueTabDot();
    // 队列变化时实时刷新「背景」按钮徽标 + 排队 tab 小红点（全局只订阅一次，避免重复）
    if (!queueSubscribed) {
        queueSubscribed = true;
        const handler = (): void => {
            updateQueueBadge();
            updateQueueTabDot();
        };
        subscribeQueue(handler);
        // 面板首次挂载时按钮可能还没渲染，轮询补挂一次徽标
        let tries = 0;
        const timer = window.setInterval(() => {
            handler();
            if (document.querySelector('#backgrounds-drawer-toggle .drawer-icon') || ++tries > 20) {
                window.clearInterval(timer);
            }
        }, 300);
    }
    // 日志页点行跳图库：由外部注入「切到图库并重渲染」的回调（避免模块循环依赖）
    setGallerySwitchHook(() => {
        setActiveTab('gallery');
        refresh();
    });
}

export { normalizeBaseUrl };

