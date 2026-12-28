/**
 * 工作流的「可编辑参数」提取与应用（纯逻辑，不碰 DOM）。
 *
 * api 格式工作流的节点结构：
 *   "88": { class_type: "XXX", inputs: { seed: 123, text: "abc", model: ["91", 0] } }
 *
 * inputs 里的值分两类：
 *   - 字面值（number / string / boolean）→ 可编辑
 *   - 连线（[节点id, 输出索引] 形式的数组）→ 只读，值由上游节点决定
 */

/** 工作流里一个可编辑输入。 */
export interface EditableInput {
    nodeId: string;
    nodeClass: string;
    nodeTitle?: string;
    key: string;
    value: unknown;
    /** 值类型，用于决定渲染成什么控件。 */
    /** 只读：lora 加载节点的槽位类输入，参数页只展示不可改（调整走「调整 Lora」）。 */
    readonlyInput?: boolean;
    kind: 'number' | 'string' | 'boolean';
}

/** 一个节点的可编辑输入集合（用于折叠分组）。 */
export interface EditableNode {
    nodeId: string;
    nodeClass: string;
    title: string;
    inputs: EditableInput[];
    /** 该节点是 lora 加载节点，参数页里整体只读（标题行标「只读」）。 */
    readonlyNode?: boolean;
}

/** 连线数组判定：[节点id, 输出索引]。 */
function isLink(v: unknown): v is [string, number] {
    return Array.isArray(v) && v.length === 2 && typeof v[0] === 'string' && typeof v[1] === 'number';
}

/**
 * 判断节点是不是 lora 加载节点（参数页里这类节点整节点只读）。
 * 命中任一即算：class_type 为 weilin Lora堆，或 inputs 里有 PowerLoraLoaderHeaderWidget（rgthree）。
 */
export function isReadonlyParamNode(node: { class_type?: string; inputs?: Record<string, unknown> }): boolean {
    if (node.class_type === WEILIN_LORA_CLASS) {
        return true;
    }
    return !!node.inputs && Object.prototype.hasOwnProperty.call(node.inputs, 'PowerLoraLoaderHeaderWidget');
}

/**
 * 把一个值压扁成单行可读文本（对象转紧凑 JSON，字符串原样）。
 * 用于 lora 槽位 `{on, lora, strength}` 这类对象输入的只读展示。
 */
function flattenValue(value: unknown): string {
    if (typeof value === 'string') {
        return value;
    }
    try {
        return JSON.stringify(value);
    } catch {
        return String(value);
    }
}

/**
 * 从 api 格式工作流提取所有可编辑参数，按节点分组。
 * 连线输入不收录（只读）；非对象节点跳过。
 * lora 加载节点内的槽位对象压扁成字符串收录，并标记 readonlyInput（参数页只读展示）。
 */
export function extractEditableNodes(workflow: Record<string, unknown>): EditableNode[] {
    const result: EditableNode[] = [];
    for (const [nodeId, rawNode] of Object.entries(workflow)) {
        if (!rawNode || typeof rawNode !== 'object') {
            continue;
        }
        const node = rawNode as { class_type?: string; inputs?: Record<string, unknown>; _meta?: { title?: string } };
        const inputsObj = node.inputs;
        if (!inputsObj || typeof inputsObj !== 'object') {
            continue;
        }
        const nodeReadonly = isReadonlyParamNode(node);
        const inputs: EditableInput[] = [];
        for (const [key, value] of Object.entries(inputsObj)) {
            if (isLink(value)) {
                continue;
            }
            const base = {
                nodeId,
                nodeClass: node.class_type ?? 'Unknown',
                nodeTitle: node._meta?.title,
                key,
            };
            if (typeof value === 'number' || typeof value === 'boolean' || typeof value === 'string') {
                const kind: EditableInput['kind'] =
                    typeof value === 'number' ? 'number' : typeof value === 'boolean' ? 'boolean' : 'string';
                inputs.push({ ...base, value, kind, readonlyInput: nodeReadonly || undefined });
                continue;
            }
            // 对象值的 lora 槽位（rgthree 的 lora_N / HeaderWidget 等）：压扁成文本，只读展示
            if (nodeReadonly && value && typeof value === 'object') {
                inputs.push({ ...base, value: flattenValue(value), kind: 'string', readonlyInput: true });
                continue;
            }
            // 其它对象值原本就跳过，保持原逻辑
        }
        if (inputs.length === 0) {
            continue;
        }
        result.push({
            nodeId,
            nodeClass: node.class_type ?? 'Unknown',
            title: node._meta?.title ?? node.class_type ?? `节点 ${nodeId}`,
            inputs,
            readonlyNode: nodeReadonly || undefined,
        });
    }

    // 按节点 id 数值排序，视觉上更稳定；非数字 id 排最后
    result.sort((a, b) => {
        const na = Number(a.nodeId);
        const nb = Number(b.nodeId);
        if (Number.isFinite(na) && Number.isFinite(nb)) {
            return na - nb;
        }
        return a.nodeId.localeCompare(b.nodeId);
    });
    return result;
}

/** 深拷贝工作流（JSON 安全，模板里不会有函数）。 */
export function cloneWorkflow(workflow: Record<string, unknown>): Record<string, unknown> {
    return JSON.parse(JSON.stringify(workflow)) as Record<string, unknown>;
}

/** 生成一个随机种子（ComfyUI 用 int，范围取安全整数）。 */
export function randomSeed(): number {
    return Math.floor(Math.random() * 2 ** 48);
}

/** 对（已克隆的）工作流套用随机化字段：{ "节点id": ["seed", ...] }。就地修改并返回。 */
export function applyRandomize(
    workflow: Record<string, unknown>,
    randomize?: Record<string, string[]>,
): Record<string, unknown> {
    const setInput = (nodeId: string, key: string, value: unknown) => {
        const node = workflow[nodeId] as { inputs?: Record<string, unknown> } | undefined;
        if (node?.inputs && Object.prototype.hasOwnProperty.call(node.inputs, key)) {
            node.inputs[key] = value;
        }
    };

    for (const [nodeId, keys] of Object.entries(randomize ?? {})) {
        for (const key of keys) {
            setInput(nodeId, key, randomSeed());
        }
    }
    return workflow;
}

/**
 * 组装最终提交给 ComfyUI 的工作流。
 * 顺序：克隆模板 → 套用随机化字段 → 替换占位符（把 {{width}} 之类转成实际值/数字）。
 *
 * 模板本身就是用户在工作流参数面板改过的唯一一份数据，这里不再套用参数覆盖。
 *
 * @param template 原始工作流模板（不会被修改）
 * @param randomize 需随机化的字段
 * @param values 占位符的替换值（prompt / width / height）
 */
export function buildFinalWorkflow(
    template: Record<string, unknown>,
    randomize: Record<string, string[]> | undefined,
    values: PlaceholderValues,
): Record<string, unknown> {
    const wf = cloneWorkflow(template);
    applyRandomize(wf, randomize);
    applyPlaceholders(wf, values);
    return wf;
}

/** lora 堆里的一条（UI 内部统一结构，读时从各节点格式转换而来）。 */
export interface LoraStrEntry {
    lora: string;
    weight: number;
    text_encoder_weight: number;
    /** 是否禁用（true = 不参与生图）。weilin 存 hidden，rgthree 存 on（取反）。 */
    hidden?: boolean;
    [k: string]: unknown;
}

/** 支持的 lora 加载节点类型。 */
export type LoraNodeType = 'weilin' | 'rgthree' | 'unknown';

/** weilin 的 lora 堆节点 class_type。 */
const WEILIN_LORA_CLASS = 'WeiLinPromptUIOnlyLoraStack';
/** rgthree 的 Power Lora Loader class_type。 */
const RGTHREE_LORA_CLASS = 'Power Lora Loader (rgthree)';

/** 判断节点的 lora 加载器类型。 */
export function detectLoraNodeType(node: { class_type?: string } | undefined): LoraNodeType {
    const ct = node?.class_type;
    if (ct === WEILIN_LORA_CLASS) {
        return 'weilin';
    }
    if (ct === RGTHREE_LORA_CLASS) {
        return 'rgthree';
    }
    return 'unknown';
}

/** 该 class_type 是否是支持的 lora 加载节点。 */
export function isLoraNodeClass(classType: string | undefined): boolean {
    return classType === WEILIN_LORA_CLASS || classType === RGTHREE_LORA_CLASS;
}

/** 从节点里取 lora 完整列表字符串（优先 temp_lora_str=完整列表，其次 lora_str）。 */
function readLoraStrRaw(node: { inputs?: Record<string, unknown> }): string | null {
    if (!node.inputs) {
        return null;
    }
    for (const key of ['temp_lora_str', 'lora_str']) {
        const v = node.inputs[key];
        if (typeof v === 'string' && v.trim()) {
            return v;
        }
    }
    return null;
}

/** rgthree 的单个 lora 槽位（inputs 里的 lora_N 值）。 */
interface RgthreeLoraSlot {
    on?: boolean;
    lora?: string;
    strength?: number;
    strengthTwo?: number;
}

/** rgthree lora_N 值是否是一个有效槽位（后端识别条件：含 on/lora/strength）。 */
function isRgthreeSlot(v: unknown): v is RgthreeLoraSlot {
    if (!v || typeof v !== 'object' || Array.isArray(v)) {
        return false;
    }
    const o = v as Record<string, unknown>;
    return 'on' in o && 'lora' in o && 'strength' in o;
}

/** 解析 weilin 的 lora_str JSON。 */
function readWeilinEntries(node: { inputs?: Record<string, unknown> }): LoraStrEntry[] {
    const raw = readLoraStrRaw(node);
    if (!raw) {
        return [];
    }
    try {
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr)) {
            return [];
        }
        return arr
            .filter((it) => it && typeof it === 'object' && typeof it.lora === 'string')
            .map((it) => ({
                ...it,
                lora: it.lora as string,
                weight: typeof it.weight === 'number' ? it.weight : 1,
                text_encoder_weight: typeof it.text_encoder_weight === 'number' ? it.text_encoder_weight : 1,
                hidden: it.hidden === true,
            }));
    } catch (err) {
        console.warn('[scu] 解析 lora_str 失败:', err);
        return [];
    }
}

/** 解析 rgthree Power Lora Loader 的 lora_* 槽位，按 key 里数字从小到大排序。 */
function readRgthreeEntries(node: { inputs?: Record<string, unknown> }): LoraStrEntry[] {
    const inputs = node.inputs ?? {};
    const keys = Object.keys(inputs)
        .filter((k) => /^lora_/i.test(k) && isRgthreeSlot(inputs[k]))
        .sort((a, b) => {
            const na = parseInt(a.replace(/^lora_/i, ''), 10);
            const nb = parseInt(b.replace(/^lora_/i, ''), 10);
            if (Number.isFinite(na) && Number.isFinite(nb)) {
                return na - nb;
            }
            return a.localeCompare(b);
        });
    return keys.map((k) => {
        const slot = inputs[k] as RgthreeLoraSlot;
        const strength = typeof slot.strength === 'number' ? slot.strength : 1;
        return {
            lora: String(slot.lora ?? ''),
            weight: strength,
            text_encoder_weight: typeof slot.strengthTwo === 'number' ? slot.strengthTwo : strength,
            hidden: slot.on === false,
        };
    });
}

/**
 * 解析工作流里 lora 加载节点当前的 lora 配置。
 * 支持 weilin 的 Lora堆 与 rgthree 的 Power Lora Loader；节点不存在或格式非法时返回 []。
 */
export function readLoraStack(workflow: Record<string, unknown>, nodeId: string | undefined): LoraStrEntry[] {
    if (!nodeId) {
        return [];
    }
    const node = workflow[nodeId] as { class_type?: string; inputs?: Record<string, unknown> } | undefined;
    if (!node) {
        return [];
    }
    const type = detectLoraNodeType(node);
    if (type === 'rgthree') {
        return readRgthreeEntries(node);
    }
    if (type === 'weilin') {
        return readWeilinEntries(node);
    }
    return [];
}

/** 写回 weilin 的 lora 堆：temp_lora_str 存完整列表，lora_str 只存启用条目。 */
function writeWeilin(node: { inputs?: Record<string, unknown> }, entries: LoraStrEntry[]): boolean {
    if (!node.inputs) {
        return false;
    }
    const fullJson = entries.length ? JSON.stringify(entries) : '';
    const enabled = entries.filter((e) => e.hidden !== true);
    const enabledJson = enabled.length ? JSON.stringify(enabled) : '';
    let wrote = false;
    if (Object.prototype.hasOwnProperty.call(node.inputs, 'temp_lora_str')) {
        node.inputs.temp_lora_str = fullJson;
        wrote = true;
    }
    if (Object.prototype.hasOwnProperty.call(node.inputs, 'lora_str')) {
        node.inputs.lora_str = enabledJson;
        wrote = true;
    }
    return wrote;
}

/**
 * 写回 rgthree 的 Power Lora Loader：先清掉所有旧 lora_* 槽位，再按顺序重写 lora_1、lora_2…
 * 其它输入（model / clip / ➕ Add Lora / HeaderWidget）原样保留。
 * 后端只认 lora_N 且含 on/lora/strength 的对象，所以严格按该结构写。
 */
function writeRgthree(node: { inputs?: Record<string, unknown> }, entries: LoraStrEntry[]): boolean {
    const inputs = node.inputs;
    if (!inputs) {
        return false;
    }
    for (const key of Object.keys(inputs)) {
        if (/^lora_/i.test(key) && isRgthreeSlot(inputs[key])) {
            delete inputs[key];
        }
    }
    entries.forEach((e, i) => {
        const slot: RgthreeLoraSlot = {
            on: e.hidden !== true,
            lora: e.lora,
            strength: typeof e.weight === 'number' ? e.weight : 1,
        };
        // strengthTwo 只在和 strength 不同时才写（rgthree 缺省时 clip 强度 = strength）
        if (typeof e.text_encoder_weight === 'number' && e.text_encoder_weight !== slot.strength) {
            slot.strengthTwo = e.text_encoder_weight;
        }
        inputs[`lora_${i + 1}`] = slot;
    });
    return true;
}

/**
 * 把 lora 配置写回工作流的 lora 加载节点（weilin / rgthree 自动分流）。
 * 节点不存在或格式不支持时返回 false。
 */
export function writeLoraStack(workflow: Record<string, unknown>, nodeId: string | undefined, entries: LoraStrEntry[]): boolean {
    if (!nodeId) {
        return false;
    }
    const node = workflow[nodeId] as { class_type?: string; inputs?: Record<string, unknown> } | undefined;
    if (!node?.inputs) {
        return false;
    }
    const type = detectLoraNodeType(node);
    if (type === 'rgthree') {
        return writeRgthree(node, entries);
    }
    if (type === 'weilin') {
        return writeWeilin(node, entries);
    }
    return false;
}

/** 占位符替换用的实际值。 */
export interface PlaceholderValues {
    prompt?: string;
    width?: number | string;
    height?: number | string;
}

/** 占位符名 → 替换值。 */
const PLACEHOLDER_KEYS = ['prompt', 'width', 'height'] as const;

/** 单个占位符正则（匹配 {{ prompt }} 这类，容忍空格）。 */
const PLACEHOLDER_RE = /\{\{\s*(prompt|width|height)\s*\}\}/g;

/** 整个字符串恰好只由一个占位符构成（可保留原始类型）。 */
const WHOLE_PLACEHOLDER_RE = /^\s*\{\{\s*(prompt|width|height)\s*\}\}\s*$/;

/**
 * 替换单个字符串值里的占位符。
 * - 整个值只有一个占位符时，按目标类型返回（width/height → number，prompt → string）。
 * - 内嵌在文本中时，一律按字符串拼接。
 * 没有占位符时原样返回。
 */
function replaceInString(input: string, values: PlaceholderValues): unknown {
    const whole = WHOLE_PLACEHOLDER_RE.exec(input);
    if (whole) {
        const key = whole[1] as (typeof PLACEHOLDER_KEYS)[number];
        const v = values[key];
        if (v === undefined) {
            return input;
        }
        if (key !== 'prompt') {
            const n = typeof v === 'number' ? v : parseFloat(v);
            return Number.isFinite(n) ? n : input;
        }
        return String(v);
    }
    return input.replace(PLACEHOLDER_RE, (match, key: string) => {
        const v = values[key as (typeof PLACEHOLDER_KEYS)[number]];
        return v === undefined ? match : String(v);
    });
}

/** 递归替换值里的所有占位符（对象/数组就地新建，不改原引用）。 */
function replaceDeep(value: unknown, values: PlaceholderValues): unknown {
    if (typeof value === 'string') {
        return replaceInString(value, values);
    }
    if (Array.isArray(value)) {
        return value.map((v) => replaceDeep(v, values));
    }
    if (value && typeof value === 'object') {
        const out: Record<string, unknown> = {};
        for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
            out[k] = replaceDeep(v, values);
        }
        return out;
    }
    return value;
}

/**
 * 把工作流里所有字符串中的占位符替换为实际值（就地修改传入的工作流，调用方应先克隆）。
 * 支持 `{{prompt}}` / `{{width}}` / `{{height}}`。
 * 整个值只含一个占位符时保留原始类型：width/height 转 number。
 */
export function applyPlaceholders(workflow: Record<string, unknown>, values: PlaceholderValues): Record<string, unknown> {
    for (const [, rawNode] of Object.entries(workflow)) {
        if (!rawNode || typeof rawNode !== 'object') {
            continue;
        }
        const node = rawNode as { inputs?: Record<string, unknown> };
        if (!node.inputs || typeof node.inputs !== 'object') {
            continue;
        }
        for (const [key, value] of Object.entries(node.inputs)) {
            if (typeof value === 'string' || (value && typeof value === 'object' && !Array.isArray(value))) {
                node.inputs[key] = replaceDeep(value, values);
            }
        }
    }
    return workflow;
}

/** 工作流里是否用到了指定占位符（用于 UI 提示）。 */
export function usesPlaceholder(workflow: Record<string, unknown>, name: string): boolean {
    const re = new RegExp(`\\{\\{\\s*${name}\\s*\\}\\}`);
    for (const [, rawNode] of Object.entries(workflow)) {
        const node = rawNode as { inputs?: Record<string, unknown> } | null;
        if (!node?.inputs) {
            continue;
        }
        for (const value of Object.values(node.inputs)) {
            if (typeof value === 'string' && re.test(value)) {
                return true;
            }
        }
    }
    return false;
}


