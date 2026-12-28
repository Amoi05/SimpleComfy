/**
 * 设置面板的渲染：顶部标签页 + 各分页内容。
 * 从 panel.ts 拆出，避免单文件过长。
 */

import { PLUGIN_VERSION, getActiveWorkflow, getWorkflows, type PromptCardStyle, type ScuSettings } from './config';
import { mountQueue, unmountQueue } from './queue-ui';
import { mountLog } from './log-ui';
import { mountGallery, unmountGallery } from './gallery-ui';
import { mountLoraInline } from './lora-ui';

/** 设置里「默认尺寸」的文本：内容为空或 1024x1024 都视为默认，不写进 UI。 */
function sizeText(settings: ScuSettings): string {
    if (!(settings.defaultWidth === 1024 && settings.defaultHeight === 1024)) {
        return `${settings.defaultWidth}x${settings.defaultHeight}`;
    }
    return '';
}

/** 解析「宽x高」文本；解析不出来返回 null。 */
export function parseSizeText(text: string): { width: number; height: number } | null {
    const m = /(\d{2,5})\s*[x×]\s*(\d{2,5})/i.exec(text);
    if (!m) {
        return null;
    }
    return { width: parseInt(m[1], 10), height: parseInt(m[2], 10) };
}

function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}
function escapeAttr(s: string): string {
    return escapeHtml(s);
}

/** 生成一个设置区块 HTML。 */
export function sectionHtml(title: string, body: string): string {
    return `
        <div class="scu-section">
            <div class="scu-section-title">${title}</div>
            <div class="scu-section-body">${body}</div>
        </div>
    `;
}

/** 工作流标签页内容。 */
function paneWorkflow(settings: ScuSettings, wfOptions: string, hasActive: boolean, hasLoraStack: boolean): string {
    return `
        ${sectionHtml('连接', `
            <div class="scu-row">
                <input class="scu-input scu-flex1" type="text" data-scu-setting="baseUrl" value="${escapeAttr(settings.baseUrl)}" placeholder="http://127.0.0.1:8188">
                <button class="scu-btn" data-scu-action="test-conn">测试连接</button>
            </div>
            <span class="scu-hint" data-scu-role="conn-status"></span>
        `)}
        ${sectionHtml('工作流', `
            <div class="scu-row">
                <button class="scu-btn" data-scu-action="upload-workflow">导入API工作流</button>
                <button class="scu-btn" data-scu-action="export-workflow"${hasActive ? '' : ' disabled'}>导出工作流</button>
                <input type="file" accept=".json,application/json" data-scu-role="workflow-file" style="display:none">
            </div>
            <label class="scu-field">
                <span class="scu-label">当前工作流</span>
                <select class="scu-input" data-scu-setting="activeWorkflow">${wfOptions}</select>
            </label>
            <div class="scu-row">
                <button class="scu-btn" data-scu-action="rename-workflow"${hasActive ? '' : ' disabled'}>重命名</button>
                <button class="scu-btn" data-scu-action="duplicate-workflow"${hasActive ? '' : ' disabled'}>复制</button>
                <button class="scu-btn scu-btn-danger" data-scu-action="delete-workflow"${hasActive ? '' : ' disabled'}>删除</button>
                <button class="scu-btn" data-scu-action="open-params"${hasActive ? '' : ' disabled'}>工作流参数</button>
            </div>
            ${loraInlineHtml(hasActive, hasLoraStack)}
        `)}
        <div class="scu-pane-version">SimpleComfy v${PLUGIN_VERSION}</div>
    `;
}

/** Lora 折叠项是否展开（刷新面板时保留状态）。 */
let loraOpen = false;

/** Lora 调整折叠项（内嵌 lora-ui）。 */
function loraInlineHtml(hasActive: boolean, hasLoraStack: boolean): string {
    if (!hasActive) {
        return '';
    }
    if (!hasLoraStack) {
        return `<div class="scu-hint">当前工作流没有可用的 Lora 加载节点，无法调整 Lora。</div>`;
    }
    return `
        <div class="scu-lora-inline${loraOpen ? ' scu-open' : ''}" data-scu-role="lora-inline">
            <button class="scu-lora-inline-summary" data-scu-action="toggle-lora-inline" aria-expanded="${loraOpen ? 'true' : 'false'}">调整 Lora 堆</button>
            <div class="scu-lora-inline-mount" data-scu-role="lora-mount"></div>
        </div>
    `;
}

/** 「更多」标签页内容：生成 + 外观（连接已移到工作流页顶部）。 */
function paneConn(settings: ScuSettings): string {
    return `
        ${sectionHtml('生成', `
            <div class="scu-row">
                <label class="scu-label">默认尺寸</label>
                <input class="scu-input scu-input-size" type="text" data-scu-setting="defaultSize" value="${escapeAttr(sizeText(settings))}" placeholder="1024x1024">
            </div>
            <div class="scu-row">
                <label class="scu-label">并发数</label>
                <input class="scu-input scu-input-num" type="number" min="1" max="8" data-scu-setting="concurrency" value="${settings.concurrency}">
                <label class="scu-label">超时(s)</label>
                <input class="scu-input scu-input-num" type="number" min="0" max="3600" step="10" data-scu-setting="timeoutSec" value="${settings.timeoutSec}">
                <div class="scu-hint">超时 = 0 时，只可手动结束或连不上 ComfyUI 时结束。</div>
            </div>
            <div class="scu-row">
                <label class="scu-label">png 备份</label>
                <label class="scu-radio"><input type="radio" name="scu-savefmt" value="webp" data-scu-setting="saveOriginal" ${settings.saveOriginal ? '' : 'checked'}> 不存（只存 webp）</label>
                <label class="scu-radio"><input type="radio" name="scu-savefmt" value="origin" data-scu-setting="saveOriginal" ${settings.saveOriginal ? 'checked' : ''}> 存 png 备份</label>
                <div class="scu-hint">图片始终以 webp 加载。存 png =额外保留一份原始 png，防止提示词解析出错</div>
            </div>
            <div class="scu-row">
                <label class="scu-label">下载提示词(.md)</label>
                <label class="scu-radio"><input class="scu-checkbox" type="checkbox" data-scu-setting="downloadMetaMd" ${settings.downloadMetaMd ? 'checked' : ''}></label>
                <div class="scu-hint">勾选时下载图片会连带 .md 提示词文件；不勾选则只下图片本体</div>
            </div>
        `)}
        ${sectionHtml('正文显示', `
            <div class="scu-row">
                <label class="scu-label">生成后自动折叠正文图片</label>
                <label class="scu-radio"><input class="scu-checkbox" type="checkbox" data-scu-setting="collapseAfterGen" ${settings.collapseAfterGen ? 'checked' : ''}></label>
                <div class="scu-hint">（只在第一次生成时起效）</div>
            </div>
            <div class="scu-row">
                <label class="scu-label">正文图片最大高度</label>
                <input class="scu-input scu-input-num scu-input-num-wide" type="number" min="50" max="4000" step="10" data-scu-setting="embedMaxHeight" value="${settings.embedMaxHeight}">
                <span class="scu-hint">px</span>
            </div>
        `)}
        ${sectionHtml('提示词卡片', `
            ${cardStyleRow('full', '全量', '显示提示词全文 + 生成 / 编辑按钮', settings.promptCardStyle)}
            ${cardStyleRow('compact', '卡片', '卡片居中，显示 3 行提示词，点卡片生成，点右下角笔改词', settings.promptCardStyle)}
            ${cardStyleRow('button', '按钮', '只显示一个 GENERATE 按钮，类智绘姬', settings.promptCardStyle)}
            <div class="scu-row scu-row-cardsetting">
                <label class="scu-radio"><input class="scu-checkbox" type="checkbox" data-scu-setting="confirmDeletePrompt" ${settings.confirmDeletePrompt ? 'checked' : ''}> 删除正文中提示词时弹窗提示</label>
            </div>
        `)}
    `;
}

/** 提示词卡片外观的一个选项行。 */
function cardStyleRow(value: PromptCardStyle, title: string, desc: string, active: PromptCardStyle): string {
    return `
        <label class="scu-card-style">
            <input type="radio" name="scu-cardstyle" value="${value}" data-scu-setting="promptCardStyle" ${value === active ? 'checked' : ''}>
            <span class="scu-card-style-main">
                <span class="scu-card-style-title">${title}</span>
                <span class="scu-hint">${desc}</span>
            </span>
        </label>
    `;
}

/** 切换 Lora 折叠项展开状态。 */
export function toggleLoraInline(): void {
    loraOpen = !loraOpen;
}

/** 当前激活的标签页。 */
let activeTab = 'workflow';

/** 切换标签页。 */
export function setActiveTab(tab: string): void {
    activeTab = tab;
}

/** 读取当前激活的标签页。 */
export function getActiveTab(): string {
    return activeTab;
}

/** 渲染整个设置面板（含标签栏与各分页）。 */
export function renderPanel(container: HTMLElement, settings: ScuSettings): void {
    const wfList = getWorkflows();
    const wfOptions = wfList.length
        ? wfList
            .map((w) => `<option value="${escapeAttr(w.name)}"${w.name === settings.activeWorkflow ? ' selected' : ''}>${escapeHtml(w.name)}</option>`)
            .join('')
        : '<option value="">（尚未导入工作流）</option>';

    const activeCfg = getActiveWorkflow(settings);
    const hasActive = !!activeCfg;
    const hasLoraStack = !!activeCfg?.loraStackNodeId;

    const tabs: Array<{ key: string; label: string }> = [
        { key: 'workflow', label: '工作流' },
        { key: 'gallery', label: '图库' },
        { key: 'queue', label: '排队' },
        { key: 'log', label: '日志' },
        { key: 'conn', label: '更多' },
    ];
    const tabBar = tabs
        .map((t) => `<div class="scu-tab${t.key === activeTab ? ' scu-tab-active' : ''}" data-scu-action="switch-tab" data-scu-tab="${t.key}">${t.label}</div>`)
        .join('');

    container.innerHTML = `
        <div class="scu-tab-bar">
            ${tabBar}
            <span class="scu-spacer"></span>
            <button class="scu-btn scu-tab-bg" data-scu-action="switch-bg" title="背景">背景</button>
        </div>
        <div class="scu-panel-body">
            <div class="scu-tab-pane" data-scu-pane="workflow"${activeTab === 'workflow' ? '' : ' style="display:none"'}>
                ${paneWorkflow(settings, wfOptions, hasActive, hasLoraStack)}
            </div>
            <div class="scu-tab-pane" data-scu-pane="gallery"${activeTab === 'gallery' ? '' : ' style="display:none"'}>
                <div data-scu-role="gallery-mount"></div>
            </div>
            <div class="scu-tab-pane" data-scu-pane="queue"${activeTab === 'queue' ? '' : ' style="display:none"'}>
                <div data-scu-role="queue-mount"></div>
            </div>
            <div class="scu-tab-pane" data-scu-pane="log"${activeTab === 'log' ? '' : ' style="display:none"'}>
                <div data-scu-role="log-mount"></div>
            </div>
            <div class="scu-tab-pane" data-scu-pane="conn"${activeTab === 'conn' ? '' : ' style="display:none"'}>
                ${paneConn(settings)}
            </div>
        </div>
    `;

    // Lora 折叠项：默认收起，展开后才挂载内嵌 lora-ui
    const loraBox = container.querySelector('[data-scu-role="lora-inline"]') as HTMLElement | null;
    if (loraBox && loraOpen) {
        const mountEl = loraBox.querySelector('[data-scu-role="lora-mount"]') as HTMLElement | null;
        if (mountEl) {
            mountEl.dataset.scuMounted = '1';
            mountLoraInline(mountEl);
        }
    }

    if (activeTab === 'gallery') {
        const m = container.querySelector('[data-scu-role="gallery-mount"]') as HTMLElement | null;
        if (m) {
            mountGallery(m);
        }
    } else {
        unmountGallery();
    }
    if (activeTab === 'queue') {
        const m = container.querySelector('[data-scu-role="queue-mount"]') as HTMLElement | null;
        if (m) {
            mountQueue(m);
        }
    } else {
        unmountQueue();
    }
    if (activeTab === 'log') {
        const m = container.querySelector('[data-scu-role="log-mount"]') as HTMLElement | null;
        if (m) {
            mountLog(m);
        }
    }
}
