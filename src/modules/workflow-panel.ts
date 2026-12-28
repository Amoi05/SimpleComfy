/**
 * 工作流参数面板（阶段 3 前置）：把一份 api 格式工作流的所有字面值参数列出来供用户调整，
 * 并让用户选择「提示词注入到哪个节点的哪个字段」。
 *
 * 设计要点：
 *   - 独立弹窗，居中显示。
 *   - 连线参数（["88", 0] 形式）只读，不收录。
 *   - seed 类字段额外提供「每次随机」开关，写入 randomizeKeys。
 *   - 点「保存」直接把编辑值写回工作流本体（WorkflowConfig.workflow），kv 里只有这一份。
 */

import { getActiveWorkflow, getSettings, getWorkflows, persistWorkflows, type ScuSettings } from './config';
import { extractEditableNodes, type EditableNode } from './workflow-params';
import { fetchModelCatalog, type ModelCatalog } from './comfy-api';
import { loadModelCatalog, saveModelCatalog } from './store';

let panelEl: HTMLElement | null = null;
let nodes: EditableNode[] = [];
let overrides: Record<string, Record<string, unknown>> = {};
let randomizeKeys: Record<string, string[]> = {};
let onSaved: (() => void) | null = null;

/** 当前面板里的模型目录缓存（打开面板时从 kv 载入，手动刷新才覆盖）。 */
let catalog: ModelCatalog | null = null;
/** 是否已从 kv 读取过目录（避免重复读）。 */
let catalogLoaded = false;
/** 目录拉取中标记（按钮置灰用）。 */
let catalogLoading = false;

function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

/** JSON 序列化（失败时退化成 String），用于只读展示对象值。 */
function safeStringify(v: unknown): string {
    try {
        return JSON.stringify(v);
    } catch {
        return String(v);
    }
}

/** 读当前值（优先覆盖值，其次模板值）。 */
function currentValue(nodeId: string, key: string, fallback: unknown): unknown {
    const ov = overrides[nodeId];
    if (ov && Object.prototype.hasOwnProperty.call(ov, key)) {
        return ov[key];
    }
    return fallback;
}

/** 该字段是否启用「每次随机」。 */
function isRandomized(nodeId: string, key: string): boolean {
    return (randomizeKeys[nodeId] ?? []).includes(key);
}

/** 单个输入行 HTML。 */
function inputRowHtml(nodeId: string, key: string, value: unknown, kind: string, readonly = false): string {
    const val = currentValue(nodeId, key, value);
    const rand = !readonly && isRandomized(nodeId, key);
    const idAttr = `data-scu-node="${escapeHtml(nodeId)}" data-scu-key="${escapeHtml(key)}"`;

    if (readonly) {
        // lora 加载节点里的参数：外观和普通输入框一致，只是置灰、不可改（调整走「调整 Lora」折叠项）
        const text = typeof val === 'string' ? val : safeStringify(val);
        return `
        <div class="scu-param-row scu-param-ro">
            <span class="scu-param-key" title="${escapeHtml(key)}">${escapeHtml(key)}</span>
            <div class="scu-param-ctrl">
                <input class="scu-input scu-input-ro" type="text" readonly value="${escapeHtml(text)}" title="${escapeHtml(text)}">
            </div>
        </div>
    `;
    }

    let control: string;
    if (kind === 'boolean') {
        control = `<input class="scu-checkbox" type="checkbox" ${idAttr} ${val ? 'checked' : ''}>`;
    } else if (kind === 'number') {
        // 数字字段也用 text 输入，允许填 {{width}} 这类占位符；
        // 纯数字走 parseFloat，占位符原样保留为字符串，生成时再替换。
        control = `<input class="scu-input scu-input-num" type="text" inputmode="decimal" ${idAttr} value="${escapeHtml(String(val))}" ${rand ? 'disabled' : ''}>`;
    } else if (typeof val === 'string' && val.length > 60) {
        control = `<textarea class="scu-input scu-textarea" rows="3" ${idAttr} ${rand ? 'disabled' : ''}>${escapeHtml(String(val))}</textarea>`;
    } else {
        control = `<input class="scu-input" type="text" ${idAttr} value="${escapeHtml(String(val))}" ${rand ? 'disabled' : ''}>`;
    }

    const isSeed = /seed/i.test(key) && kind === 'number';
    const randToggle = isSeed
        ? `<label class="scu-mini-label scu-rand-toggle" title="勾选后每次生成都用随机值">
                <input class="scu-checkbox" type="checkbox" data-scu-action="toggle-random" ${idAttr} ${rand ? 'checked' : ''}> 每次随机
            </label>`
        : '';

    return `
        <div class="scu-param-row${rand ? ' scu-param-random' : ''}">
            <span class="scu-param-key" title="${escapeHtml(key)}">${escapeHtml(key)}</span>
            <div class="scu-param-ctrl">${control}</div>
            ${randToggle}
        </div>
    `;
}


/** 模型目录里一个分组（类别标题 + 候选值列表）。 */
interface CatalogGroup {
    label: string;
    values: string[];
}

/** 把 catalog 转成分组列表。 */
function catalogGroups(c: ModelCatalog): CatalogGroup[] {
    return [
        { label: '模型', values: c.checkpoints ?? [] },
        { label: 'VAE', values: c.vae ?? [] },
        { label: '编码器', values: c.clip ?? [] },
        { label: '采样器', values: c.samplers ?? [] },
        { label: '调度器', values: c.schedulers ?? [] },
    ];
}

/** 生成「可用模型」折叠项 HTML：每类一行「标签 + 下拉框 + 复制按钮」。 */
function catalogHtml(): string {
    const loadingTag = catalogLoading ? '<span class="scu-hint"> · 拉取中…</span>' : '';
    let inner: string;
    if (!catalog) {
        inner = `<div class="scu-empty">尚未拉取，点击右上角刷新${loadingTag}</div>`;
    } else {
        const when = catalog.updatedAt ? new Date(catalog.updatedAt) : null;
        const pad = (n: number) => String(n).padStart(2, '0');
        const whenText = when
            ? `${when.getFullYear()}-${pad(when.getMonth() + 1)}-${pad(when.getDate())} ${pad(when.getHours())}:${pad(when.getMinutes())}`
            : '';
        const rows = catalogGroups(catalog)
            .map((g, gi) => {
                const opts = g.values
                    .map((v) => `<option value="${escapeHtml(v)}">${escapeHtml(v)}</option>`)
                    .join('');
                return `
            <div class="scu-catalog-row">
                <span class="scu-catalog-label">${escapeHtml(g.label)}</span>
                <select class="scu-input scu-catalog-select" data-scu-catalog-group="${gi}"${g.values.length ? '' : ' disabled'}>
                    ${g.values.length ? opts : '<option value="">（无）</option>'}
                </select>
                <button class="scu-btn scu-btn-icon scu-catalog-copy" data-scu-action="copy-catalog" data-scu-catalog-group="${gi}" title="复制选中值"${g.values.length ? '' : ' disabled'}>
                    <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V5a2 2 0 0 1 2-2h10"/></svg>
                </button>
            </div>`;
            })
            .join('');
        inner = `
            ${whenText ? `<div class="scu-hint">上次刷新：${escapeHtml(whenText)}</div>` : ''}
            <div class="scu-catalog-rows">${rows}</div>
        `;
    }
    return `
        <details class="scu-param-group scu-catalog-group-wrap">
            <summary class="scu-param-group-title">
                <span class="scu-param-node-title">可用模型 / VAE / 编码器 / 采样器 / 调度器</span>
                <span class="scu-spacer"></span>
                <button class="scu-btn scu-btn-icon" data-scu-action="refresh-catalog" title="刷新可用列表"${catalogLoading ? ' disabled' : ''}>
                    <i class="fa-solid fa-rotate"></i>
                </button>
            </summary>
            <div class="scu-param-group-body scu-catalog-body">
                ${inner}
            </div>
        </details>
    `;
}

/** 渲染整个参数面板。 */
function render(): void {
    if (!panelEl) {
        return;
    }
    const settings = getSettings();
    const active = getActiveWorkflow(settings);
    const wfName = active ? active.name : '（无）';

    const nodeHtml = nodes.length
        ? nodes
              .map(
                  (n) => `
            <details class="scu-param-group" open>
                <summary class="scu-param-group-title">
                    <span class="scu-param-node-id">${escapeHtml(n.nodeId)}</span>
                    <span class="scu-param-node-title">${escapeHtml(n.title)}</span>
                    ${n.readonlyNode ? '<span class="scu-param-readonly-tag" title="Lora 加载节点，请在「调整 Lora 堆」里修改">只读</span>' : ''}
                </summary>
                <div class="scu-param-group-body">
                    ${n.inputs.map((i) => inputRowHtml(n.nodeId, i.key, i.value, i.kind, i.readonlyInput)).join('')}
                </div>
            </details>
        `,
              )
              .join('')
        : '<div class="scu-empty">该工作流没有可调参数</div>';

    panelEl.innerHTML = `
        <div class="scu-panel-header">
            <span class="scu-panel-title">工作流参数 · ${escapeHtml(wfName)}</span>
            <button class="scu-btn scu-btn-icon" data-scu-action="close-params" title="关闭">
                <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
            </button>
        </div>
        <div class="scu-param-target">
            <div class="scu-placeholder-row">
                <span class="scu-hint">占位符（点击复制）：</span>
                <div class="scu-placeholder-btn" data-scu-action="copy-placeholder" data-scu-copy="&#123;&#123;prompt&#125;&#125;" title="复制提示词占位符">&#123;&#123;prompt&#125;&#125;</div>
                <div class="scu-placeholder-btn" data-scu-action="copy-placeholder" data-scu-copy="&#123;&#123;width&#125;&#125;" title="复制宽度占位符">&#123;&#123;width&#125;&#125;</div>
                <div class="scu-placeholder-btn" data-scu-action="copy-placeholder" data-scu-copy="&#123;&#123;height&#125;&#125;" title="复制高度占位符">&#123;&#123;height&#125;&#125;</div>
            </div>
            <div class="scu-hint">在工作流对应字段里写入占位符，生成时自动替换；宽高未传参时用设置里的默认尺寸</div>
        </div>
        <div class="scu-panel-body">
            ${catalogHtml()}
            ${nodeHtml}
        </div>
        <div class="scu-panel-footer">
            <button class="scu-btn scu-btn-primary" data-scu-action="save-params">保存</button>
        </div>
    `;
}

/** 记录一次覆盖值（就地写入运行时副本）。 */
function setOverride(nodeId: string, key: string, value: unknown): void {
    overrides[nodeId] = overrides[nodeId] ?? {};
    overrides[nodeId][key] = value;
}

/** 切换某字段的「每次随机」。 */
function toggleRandom(nodeId: string, key: string): void {
    const list = randomizeKeys[nodeId] ?? [];
    const idx = list.indexOf(key);
    if (idx >= 0) {
        list.splice(idx, 1);
    } else {
        list.push(key);
    }
    if (list.length) {
        randomizeKeys[nodeId] = list;
    } else {
        delete randomizeKeys[nodeId];
    }
    render();
}

/** 保存：把编辑值写回工作流本体，随机策略写回 randomizeKeys。 */
function doSave(): void {
    const settings = getSettings();
    const active = getActiveWorkflow(settings);
    if (!active) {
        return;
    }
    // 编辑值直接写进工作流本体的对应节点 inputs（kv 里唯一一份工作流数据）
    for (const [nodeId, fields] of Object.entries(overrides)) {
        const node = active.workflow[nodeId] as { inputs?: Record<string, unknown> } | undefined;
        if (!node?.inputs) {
            continue;
        }
        for (const [key, value] of Object.entries(fields)) {
            if (Object.prototype.hasOwnProperty.call(node.inputs, key)) {
                node.inputs[key] = value;
            }
        }
    }
    const cleanRandom: Record<string, string[]> = {};
    for (const [nodeId, keys] of Object.entries(randomizeKeys)) {
        if (keys.length) {
            cleanRandom[nodeId] = keys;
        }
    }
    if (Object.keys(cleanRandom).length) {
        active.randomizeKeys = cleanRandom;
    } else {
        delete active.randomizeKeys;
    }
    // active.workflow 是内存缓存里的对象，改完整包落盘
    persistWorkflows(getWorkflows());
    onSaved?.();
    closeParams();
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

/** 从 kv 载入模型目录缓存（只做一次）。 */
async function ensureCatalogLoaded(): Promise<void> {
    if (catalogLoaded) {
        return;
    }
    catalogLoaded = true;
    const cached = await loadModelCatalog();
    if (cached && typeof cached === 'object') {
        catalog = cached as ModelCatalog;
        render();
    }
}

/** 拉取模型目录（手动刷新），成功后覆盖写回 kv。 */
async function doFetchCatalog(): Promise<void> {
    if (catalogLoading) {
        return;
    }
    catalogLoading = true;
    render();
    try {
        const settings = getSettings();
        const next = await fetchModelCatalog(settings.baseUrl);
        catalog = next;
        void saveModelCatalog(next).catch((err) => console.warn('[scu] 写模型目录缓存失败:', err));
    } catch (err) {
        console.error('[scu] 拉取模型目录失败:', err);
    } finally {
        catalogLoading = false;
        render();
    }
}


/** 绑定面板事件。 */
function bind(): void {
    if (!panelEl) {
        return;
    }
    const root = panelEl;

    // 吞掉面板内的按下事件：酒馆「点空白处合上抽屉」挂在 mousedown 上，
    // 它比 click 更早，只拦 click 不够——点面板边缘会把设置抽屉也关掉。
    // 只在面板自己身上拦，面板外的真实空白仍可正常关闭抽屉。
    const swallow = (ev: Event): void => ev.stopPropagation();
    root.addEventListener('mousedown', swallow, true);

    root.addEventListener('click', (e) => {
        const btn = (e.target as HTMLElement).closest<HTMLElement>('[data-scu-action]');
        if (!btn) {
            return;
        }
        const action = btn.dataset.scuAction;
        if (action === 'close-params') {
            closeParams();
            return;
        }
        if (action === 'save-params') {
            doSave();
            return;
        }
        if (action === 'toggle-random') {
            // checkbox 的切换在 change 里处理，这里忽略避免双重触发
            return;
        }
        if (action === 'refresh-catalog') {
            // 按钮在 <summary> 里，拦下避免顺带切换折叠
            e.preventDefault();
            e.stopPropagation();
            void doFetchCatalog();
            return;
        }
        if (action === 'copy-catalog') {
            e.preventDefault();
            e.stopPropagation();
            const gi = btn.dataset.scuCatalogGroup;
            const sel = root.querySelector<HTMLSelectElement>(`select[data-scu-catalog-group="${gi}"]`);
            const text = sel?.value ?? '';
            void copyText(text).then((ok) => {
                if (!ok) {
                    console.warn('[scu] 复制失败:', text);
                }
            });
            return;
        }
        if (action === 'copy-placeholder') {
            e.preventDefault();
            e.stopPropagation();
            const text = btn.dataset.scuCopy ?? '';
            void copyText(text).then((ok) => {
                if (!ok) {
                    console.warn('[scu] 复制占位符失败:', text);
                }
            });
            return;
        }
    });

    // 「每次随机」勾选框：放 change 里，避免 render 打断默认切换
    root.addEventListener('change', (e) => {
        const el = e.target as HTMLInputElement;
        if (el instanceof HTMLInputElement && el.dataset.scuAction === 'toggle-random') {
            const nodeId = el.dataset.scuNode;
            const key = el.dataset.scuKey;
            if (nodeId && key) {
                toggleRandom(nodeId, key);
            }
            return;
        }
    });

    // 输入即时写回运行时副本
    root.addEventListener('input', (e) => {
        const el = e.target as HTMLInputElement | HTMLTextAreaElement;
        const nodeId = el.dataset.scuNode;
        const key = el.dataset.scuKey;
        if (!nodeId || !key) {
            return;
        }
        if (el instanceof HTMLInputElement && el.type === 'checkbox') {
            setOverride(nodeId, key, el.checked);
            return;
        }
        const origin = findOriginValue(nodeId, key);
        const raw = el.value.trim();
        // 含占位符或非纯数字 → 原样存字符串，让生成时替换；纯数字 → 存 number
        if (typeof origin === 'number' && raw !== '' && !/\{\{/.test(raw) && Number.isFinite(parseFloat(raw))) {
            setOverride(nodeId, key, parseFloat(raw));
            return;
        }
        setOverride(nodeId, key, el.value);
    });
}

/** 取模板里的原始值（用于判断数字/字符串类型）。 */
function findOriginValue(nodeId: string, key: string): unknown {
    const n = nodes.find((x) => x.nodeId === nodeId);
    return n?.inputs.find((i) => i.key === key)?.value;
}

/** 点面板外部关闭面板的 document 监听（打开时挂、关闭时摘）。 */
let outsideHandler: ((ev: MouseEvent) => void) | null = null;

/** 关闭面板。 */
function closeParams(): void {
    if (outsideHandler) {
        document.removeEventListener('mousedown', outsideHandler, true);
        outsideHandler = null;
    }
    panelEl?.remove();
    panelEl = null;
}

/** 打开参数面板。 */
export function openWorkflowPanel(_settings: ScuSettings, savedCb?: () => void): void {
    onSaved = savedCb ?? null;
    const settings = getSettings();
    const active = getActiveWorkflow(settings);
    if (!active) {
        return;
    }
    nodes = extractEditableNodes(active.workflow);
    // 编辑值暂存区从空开始；面板显示的 fallback 就是工作流本体值，只有用户改过的才进 overrides。
    overrides = {};
    randomizeKeys = JSON.parse(JSON.stringify(active.randomizeKeys ?? {})) as Record<string, string[]>;

    if (panelEl) {
        render();
        void ensureCatalogLoaded();
        return;
    }
    const panel = document.createElement('div');
    panel.className = 'scu-panel scu-param-panel';
    document.body.appendChild(panel);
    panelEl = panel;
    render();
    bind();
    void ensureCatalogLoaded();

    // 点面板外任意位置：关闭参数面板，且吞掉这次 mousedown 不让酒馆合抽屉（设置页面留下）。
    // document capture 阶段先于面板自身监听；target 在面板内就交给面板自己处理，这里直接放过。
    outsideHandler = (ev: MouseEvent) => {
        if (!panelEl) {
            return;
        }
        const target = ev.target as Node | null;
        if (target && panelEl.contains(target)) {
            return;
        }
        ev.stopPropagation();
        closeParams();
    };
    document.addEventListener('mousedown', outsideHandler, true);
}
