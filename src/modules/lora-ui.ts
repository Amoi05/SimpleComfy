/**
 * Lora 列表与调参界面（内嵌到设置面板工作流页的折叠项里）。
 *
 * 数据来源与归属：
 *   - lora 配置只保存在工作流 json 的 Lora堆 节点。
 *   - temp_lora_str = 完整列表（含 hidden 标记）；lora_str = 仅 hidden=false 的启用条目。
 *   - 每次改动（开关/强度/增删）立即写回工作流，无需保存按钮。
 *
 * 布局：已选区在上，候选区在下。候选列表排除已选。
 * 候选来源：weilin / rgthree 的 loras/info（带触发词、预览图），都不可用时降级到原生 /models/loras。
 * 不默认联网拉取：需手动点候选标题行的「刷新」按钮（或载入缓存）。
 *
 * 缩略图点一下看大图（只放大图片本身），点卡片其它区域仍是「加入已选」。
 * 缩略图不直接挂远程大图：拉回来后压成小 webp 存进 store（lorathumbs 表），之后只读缓存；
 * 手动刷新 lora 列表时整目录清空重下。
 */

import { fetchLoraList, toCivitaiRed, type LoraInfo } from './comfy-api';
import { openLoraThumbViewer, type LoraImageParams } from './lora-thumb-viewer';
import { getActiveWorkflow, getSettings, getWorkflows, persistWorkflows } from './config';
import { readLoraStack, writeLoraStack, type LoraStrEntry } from './workflow-params';
import { cacheLoraImageFromUrl, cacheLoraThumbFromUrl, listLoraThumbKeys, loadLoraImage, loadLoraList, loadLoraThumbInfo, loraImageKey, pruneLoraImages, pruneLoraThumbs, saveLoraCache } from './store';

/** 面板内缓存的 lora 列表（打开时从 kv 载入，刷新后覆盖并写回 kv）。 */
let loraCache: LoraInfo[] = [];

/** 是否已经从 kv 读取过缓存（避免重复读）。 */
let cacheLoaded = false;

/** 当前编辑中的 lora 堆（从工作流解析，改动即时写回）。 */
let selected: LoraStrEntry[] = [];

/** 搜索过滤词。 */
let filterText = '';

/** 当前选中的文件夹筛选项（'' = 全部）。 */
let folderFilter = '';

/** 「隐藏文本强度」开关的 localStorage key（纯显示偏好，跨刷新保留）。 */
const HIDE_TE_LS_KEY = 'scu-lora-hide-te-weight';

function readHideTeWeight(): boolean {
    try {
        return window.localStorage.getItem(HIDE_TE_LS_KEY) === '1';
    } catch {
        return false;
    }
}

/** 是否隐藏已选行的文本强度输入框（隐藏只影响显示，不改写已保存的值）。 */
let hideTeWeight = readHideTeWeight();

/** 内嵌容器根节点引用。 */
let rootEl: HTMLElement | null = null;

/** 改动后通知设置面板刷新。 */
let onChanged: (() => void) | null = null;

/** store 里已有缩略图的 lora 名集合（渲染时直接显示，不用逐张读文件）。 */
let thumbKeys: Set<string> = new Set();

/**
 * 加载代次：面板重渲染/重新挂载会 +1。
 * 因为写缓存是异步的（拼 key → setBlob），而 store 写入没有原子性，
 * 如果「刷新列表清空缩略图」和「上一轮还在写」撞在一起，就会出现清完了又冒出一批旧图。
 */
let thumbGen = 0;

/** 滚动进视口才去读/下载缩略图，避免一开面板同时解压几十张大图卡住。 */
const thumbObserver =
    typeof IntersectionObserver === 'function'
        ? new IntersectionObserver(
              (entries) => {
                  const observer = thumbObserver;
                  if (!observer) {
                      return;
                  }
                  for (const entry of entries) {
                      if (!entry.isIntersecting) {
                          continue;
                      }
                      const box = entry.target as HTMLElement;
                      observer.unobserve(box);
                      void hydrateThumb(box);
                  }
              },
              { rootMargin: '120px' },
          )
        : null;

/** 老缓存无来源记录时，暂存缩略图 dataURL 作为「点开大图」的兜底（按 DOM 元素索引）。 */
const thumbFallback = new WeakMap<HTMLElement, string>();

/** lora 文件路径 → 缩略图缓存 key（与 store.saveLoraThumb 保持一致：洗掉非法字符 + 短哈希）。 */
function thumbKeyOf(lora: string): string {
    const base =
        String(lora ?? '')
            .replace(/\\/g, '/')
            .split('/')
            .pop()
            ?.replace(/\.safetensors$/i, '') ?? '';
    let h = 5381;
    for (let i = 0; i < base.length; i++) {
        h = (h * 33) ^ base.charCodeAt(i);
    }
    const hash = (h >>> 0).toString(16).padStart(8, '0').slice(0, 6);
    const clean = base.replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^[.]+/, '_');
    return `${clean}_${hash}`;
}

function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

/** 取文件名（去掉目录和扩展名）用于展示。 */
function shortName(file: string): string {
    const base = file.replace(/\\/g, '/').split('/').pop() ?? file;
    return base.replace(/\.safetensors$/i, '');
}

/** 取 lora 文件所在文件夹（规范化斜杠、去掉文件名）；没有目录返回 ''（代表根目录/全部）。 */
function folderOf(file: string): string {
    const norm = file.replace(/\\/g, '/');
    const idx = norm.lastIndexOf('/');
    return idx > 0 ? norm.slice(0, idx) : '';
}

/** 收集候选里所有不重复的文件夹名（排序后返回，根目录 '' 排最前）。 */
function collectFolders(): string[] {
    const set = new Set<string>();
    for (const info of loraCache) {
        set.add(folderOf(info.file));
    }
    const list = Array.from(set).sort((a, b) => (a === '' ? -1 : b === '' ? 1 : a.localeCompare(b)));
    return list;
}

/** 判断某个 lora 是否在服务器上不存在（只在已拉取过列表时判定）。 */
function isMissing(file: string): boolean {
    if (loraCache.length === 0) {
        return false;
    }
    return !loraCache.some((i) => i.file === file);
}

/** 按文件路径找候选缓存里的 lora 详情（用于取预览图）。 */
function findInfo(file: string): LoraInfo | undefined {
    return loraCache.find((i) => i.file === file);
}

/** 封面图是否带生成参数（rgthree 的 civitai 示例图才有，本地封面没有）。 */
function imageHasParams(img: Record<string, unknown>): boolean {
    return !!(
        img.positive ||
        img.negative ||
        img.steps !== undefined ||
        img.cfg !== undefined ||
        img.sampler ||
        img.model
    );
}

function extractParams(img: Record<string, unknown>): LoraImageParams {
    return {
        seed: img.seed as LoraImageParams['seed'],
        steps: img.steps as LoraImageParams['steps'],
        cfg: img.cfg as LoraImageParams['cfg'],
        sampler: img.sampler as string | undefined,
        model: img.model as string | undefined,
        positive: img.positive as string | undefined,
        negative: img.negative as string | undefined,
        width: img.width as number | undefined,
        height: img.height as number | undefined,
    };
}

/**
 * 找 lora 的展示图：优先第一张带参数的 civitai 示例图（作者封面图），
 * 没有就退回第一张图（本地封面）；都没有返回 null。
 */
function displayImageOf(info: LoraInfo | undefined): { url: string; params?: LoraImageParams } | null {
    const images = (info?.images ?? []).filter(
        (i): i is NonNullable<typeof i> => !!i && typeof i.url === 'string' && !!i.url,
    );
    if (!images.length) {
        return null;
    }
    const withParams = images.find((img) => imageHasParams(img as unknown as Record<string, unknown>));
    const pick = withParams ?? images[0];
    return {
        url: pick.url as string,
        params: withParams ? extractParams(withParams as unknown as Record<string, unknown>) : undefined,
    };
}

/**
 * 从 lora 详情里取 civitai 模型页 URL（兼容旧缓存）：
 * 优先用规范化后的 civitaiUrl，其次现场从 links / raw.civitai 推算。
 */
function civitaiUrlOf(info: LoraInfo | undefined): string {
    if (!info) {
        return '';
    }
    if (typeof info.civitaiUrl === 'string' && info.civitaiUrl) {
        return toCivitaiRed(info.civitaiUrl);
    }
    const raw = info as unknown as Record<string, unknown>;
    const links = raw.links;
    if (Array.isArray(links)) {
        const model = links.find(
            (l): l is string => typeof l === 'string' && /^https?:\/\/(www\.)?civitai\.(com|red)\/models\//i.test(l),
        );
        if (model) {
            return toCivitaiRed(model);
        }
        const any = links.find(
            (l): l is string => typeof l === 'string' && /^https?:\/\/(www\.)?civitai\.(com|red)\//i.test(l),
        );
        if (any) {
            return toCivitaiRed(any);
        }
    }
    const civitai = (raw.raw as { civitai?: Record<string, unknown> } | undefined)?.civitai;
    const modelId = civitai && typeof civitai.modelId === 'number' ? civitai.modelId : undefined;
    const versionId = civitai && typeof civitai.id === 'number' ? civitai.id : undefined;
    if (modelId) {
        return `https://civitai.red/models/${modelId}` + (versionId ? `?modelVersionId=${versionId}` : '');
    }
    return '';
}

/** 生成已选区的单个条目 HTML。 */
function selectedItemHtml(entry: LoraStrEntry, idx: number): string {
    const missing = isMissing(entry.lora);
    const off = entry.hidden === true;
    const info = findInfo(entry.lora);
    const disp = displayImageOf(info);
    const civitai = civitaiUrlOf(info);
    // 服务器上不存在就肯定没图：不画缩略图，也不留斜纹占位
    const thumb = disp && !missing
        ? `<div class="scu-lora-thumb scu-lora-sel-thumb" data-scu-role="thumb" data-scu-lora="${escapeHtml(entry.lora)}" data-scu-civitai="${escapeHtml(civitai)}" data-scu-thumb-urls="${escapeHtml(disp.url)}"></div>`
        : '';
    const weightInput = `<input class="scu-input scu-lora-num" type="number" step="0.05" data-scu-w="weight" data-scu-sel-index="${idx}" value="${escapeHtml(String(entry.weight))}" title="强度（Ctrl+滚轮可调）">`;
    const teInput = hideTeWeight
        ? ''
        : `<input class="scu-input scu-lora-num" type="number" step="0.05" data-scu-w="te" data-scu-sel-index="${idx}" value="${escapeHtml(String(entry.text_encoder_weight))}" title="文本强度（Ctrl+滚轮可调）">`;
    const trigger = (info?.trainedWords ?? []).slice(0, 3).join(', ');
    return `
        <div class="scu-lora-selected-item${missing ? ' scu-lora-missing' : ''}${off ? ' scu-lora-off' : ''}" data-scu-sel-index="${idx}" draggable="true">
            <div class="scu-lora-selected-main">
                ${thumb}
                <label class="scu-lora-switch" title="启用 / 关闭（关闭后保留但不在 lora_str 中，temp_lora_str 里标记 hidden）">
                    <input type="checkbox" data-scu-toggle="hidden" data-scu-sel-index="${idx}" ${off ? '' : 'checked'}>
                    <span class="scu-lora-switch-track"><span class="scu-lora-switch-knob"></span></span>
                </label>
                <div class="scu-lora-selected-name" title="${escapeHtml(entry.lora)}">
                    ${escapeHtml(shortName(entry.lora))}${missing ? ' <span class="scu-lora-missing-tag">不存在</span>' : ''}
                </div>
                ${weightInput}
                ${teInput}
                <button class="scu-btn scu-btn-icon scu-btn-danger scu-lora-remove" data-scu-action="remove-lora" data-scu-sel-index="${idx}" title="移除">
                    <svg viewBox="0 0 24 24" width="11" height="11" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M18 6 6 18M6 6l12 12"/></svg>
                </button>
            </div>
            ${trigger ? `<div class="scu-lora-selected-trigger" title="${escapeHtml(trigger)}">${escapeHtml(trigger)}</div>` : ''}
        </div>
    `;
}



/** 生成候选列表里单个 lora 的 HTML。 */
function candidateItemHtml(info: LoraInfo): string {
    const disp = displayImageOf(info);
    const trigger = (info.trainedWords ?? []).slice(0, 3).join(', ');
    const civitai = civitaiUrlOf(info);
    // 没拉到预览图就不占位，省掉那个方格
    const thumb = disp
        ? `<div class="scu-lora-thumb" data-scu-role="thumb" data-scu-lora="${escapeHtml(info.file)}" data-scu-civitai="${escapeHtml(civitai)}" data-scu-thumb-urls="${escapeHtml(disp.url)}"></div>`
        : '';
    return `
        <div class="scu-lora-cand" data-scu-cand-file="${escapeHtml(info.file)}">
            ${thumb}
            <div class="scu-lora-cand-info">
                <div class="scu-lora-cand-name" title="${escapeHtml(info.file)}">${escapeHtml(shortName(info.file))}</div>
                ${info.name ? `<div class="scu-lora-cand-model" title="${escapeHtml(info.name)}">${escapeHtml(info.name)}</div>` : ''}
                ${trigger ? `<div class="scu-lora-cand-trigger" title="${escapeHtml(trigger)}">${escapeHtml(trigger)}</div>` : ''}
            </div>
            <div class="scu-lora-cand-toggle">+</div>
        </div>
    `;
}

/** 给刚渲染出的缩略图占位接上加载：有缓存的立刻显示，没有的滚动进视口再下载。 */
function fillThumbs(root: HTMLElement): void {
    root.querySelectorAll<HTMLElement>('[data-scu-role="thumb"]').forEach((box) => {
        if (box.dataset.scuThumbStarted === '1') {
            return;
        }
        box.dataset.scuThumbStarted = '1';
        const cached = thumbKeys.has(thumbKeyOf(box.dataset.scuLora ?? ''));
        if (cached || !thumbObserver) {
            void hydrateThumb(box);
            return;
        }
        thumbObserver.observe(box);
    });
}

/** 把一个缩略图格子填上图：先读 store 缓存，没有就取原图（url / base64）压成小 webp 存下来。 */
async function hydrateThumb(box: HTMLElement): Promise<void> {
    if (!box.isConnected || box.dataset.scuThumbDone === '1') {
        return;
    }
    const lora = box.dataset.scuLora ?? '';
    const urls = (box.dataset.scuThumbUrls ?? '').split('|').filter(Boolean);
    if (!urls.length) {
        box.classList.add('scu-lora-thumb-empty');
        return;
    }
    let info = await loadLoraThumbInfo(lora);
    let source = info?.sourceUrl ?? '';
    // 每张图开做前记下当前代次：中途面板重挂载/刷新列表，就放弃这一张（不再往 store 写旧图）
    const gen = thumbGen;
    for (let i = 0; !info && i < urls.length; i++) {
        const small = await cacheLoraThumbFromUrl(lora, urls[i]);
        if (gen !== thumbGen) {
            return;
        }
        if (small) {
            info = { blob: small, sourceUrl: urls[i] };
            source = urls[i];
        }
    }
    if (!box.isConnected) {
        return;
    }
    const blob = info?.blob ?? null;
    if (!blob) {
        box.classList.add('scu-lora-thumb-empty');
        return;
    }
    box.dataset.scuThumbDone = '1';
    // 看大图用原图（缩略图只有几十像素，放大看没用）；来源不明时不设，避免点开显示成另一张
    if (source) {
        box.dataset.scuThumbOk = source;
        thumbFallback.delete(box);
    } else {
        // 老缓存没记来源：留一份缩略图 dataURL 兜底，点开时至少跟看到的一致
        const reader = new FileReader();
        reader.onload = () => {
            if (box.isConnected && !box.dataset.scuThumbOk && typeof reader.result === 'string') {
                thumbFallback.set(box, reader.result);
            }
        };
        reader.readAsDataURL(blob);
    }
    const url = URL.createObjectURL(blob);
    const img = new Image();
    img.alt = '';
    img.onload = () => URL.revokeObjectURL(url);
    img.onerror = () => {
        URL.revokeObjectURL(url);
        box.classList.add('scu-lora-thumb-empty');
    };
    img.src = url;
    box.innerHTML = '';
    box.appendChild(img);
}

/** 候选过滤：排除已选 + 文件夹筛选 + 搜索词（搜索只搜当前选中文件夹的内容）。 */
function filteredCandidates(): LoraInfo[] {
    const selectedFiles = new Set(selected.map((e) => e.lora));
    const kw = filterText.toLowerCase();
    return loraCache.filter((i) => {
        if (selectedFiles.has(i.file)) {
            return false;
        }
        if (folderFilter && folderOf(i.file) !== folderFilter) {
            return false;
        }
        if (kw && !i.file.toLowerCase().includes(kw)) {
            return false;
        }
        return true;
    });
}

/** 候选列表 HTML。 */
function candidateListHtml(): string {
    if (!loraCache.length) {
        return '<div class="scu-empty">尚未拉取 Lora 列表，点击上方刷新按钮</div>';
    }
    const filtered = filteredCandidates();
    return filtered.length ? filtered.map(candidateItemHtml).join('') : '<div class="scu-empty">无匹配结果</div>';
}

/** 文件夹下拉 HTML（选项：全部 + 每个文件夹）。 */
function folderSelectHtml(): string {
    const folders = collectFolders();
    const opts = [`<option value=""${folderFilter === '' ? ' selected' : ''}>全部文件夹</option>`];
    for (const f of folders) {
        const label = f === '' ? '（根目录）' : f;
        opts.push(`<option value="${escapeHtml(f)}"${folderFilter === f ? ' selected' : ''}>${escapeHtml(label)}</option>`);
    }
    return `<select class="scu-input scu-lora-folder" data-scu-role="folder-filter">${opts.join('')}</select>`;
}

/** 渲染整个 lora 内嵌界面。 */
function render(): void {
    if (!rootEl) {
        return;
    }
    const count = loraCache.length;
    const filtered = filteredCandidates();
    const selectedHtml = selected.length
        ? selected.map(selectedItemHtml).join('')
        : '<div class="scu-empty">未选择任何 Lora</div>';
    const candCountText = count ? `${filtered.length} / ${count}` : '';

    // 整块重建会重置滚动容器 scrollTop（增删 lora 后候选/已选列表「跳回开头」的根因）：
    // 重建前记下两个列表的滚动位置，重建后写回，保持用户当前滚动位置。
    const candListOld = rootEl.querySelector('.scu-lora-cand-list');
    const selListOld = rootEl.querySelector('.scu-lora-selected-list');
    const candScroll = candListOld ? candListOld.scrollTop : 0;
    const selScroll = selListOld ? selListOld.scrollTop : 0;

    rootEl.innerHTML = `
        <div class="scu-lora-inline-body">
            <div class="scu-lora-cols">
                <div class="scu-lora-col-sel">
                    <div class="scu-lora-sel-head">
                        <span class="scu-lora-section-title">已选（${selected.length}）</span>
                        <span class="scu-spacer"></span>
                        <label class="scu-mini-label scu-lora-hide-te" title="隐藏文本强度输入框（已设置的值仍保留并生效）">
                            <input class="scu-checkbox" type="checkbox" data-scu-role="hide-te-weight"${hideTeWeight ? ' checked' : ''}> 隐藏文本强度
                        </label>
                    </div>
                    <div class="scu-lora-selected-list">${selectedHtml}</div>
                </div>
                <div class="scu-lora-col-cand">
                    <div class="scu-lora-cand-head">
                        <span class="scu-lora-section-title">候选${candCountText ? `<span class="scu-hint" data-scu-role="fetch-status"> · ${candCountText}</span>` : '<span class="scu-hint" data-scu-role="fetch-status"></span>'}</span>
                        <span class="scu-spacer"></span>
                        <button class="scu-btn scu-btn-icon" data-scu-action="refresh-lora" title="刷新 Lora 列表">
                            <i class="fa-solid fa-rotate"></i>
                        </button>
                    </div>
                    <input class="scu-input scu-lora-search" type="text" placeholder="搜索 lora…" data-scu-role="filter" value="${escapeHtml(filterText)}">
                    ${folderSelectHtml()}
                    <div class="scu-lora-cand-list">${candidateListHtml()}</div>
                </div>
            </div>
        </div>
    `;
    const candListNew = rootEl.querySelector('.scu-lora-cand-list');
    const selListNew = rootEl.querySelector('.scu-lora-selected-list');
    if (candListNew) {
        candListNew.scrollTop = candScroll;
    }
    if (selListNew) {
        selListNew.scrollTop = selScroll;
    }
    fillThumbs(rootEl);
}

/** 只重渲染候选列表（搜索时避免整块重排导致输入框失焦）。 */
function renderCandidateListOnly(): void {
    if (!rootEl) {
        return;
    }
    const box = rootEl.querySelector('.scu-lora-cand-list');
    if (box) {
        box.innerHTML = candidateListHtml();
        fillThumbs(box as HTMLElement);
    }
    const statusEl = rootEl.querySelector('[data-scu-role="fetch-status"]') as HTMLElement | null;
    if (statusEl) {
        const count = loraCache.length;
        statusEl.textContent = count ? ` · ${filteredCandidates().length} / ${count}` : '';
    }
}

/** 从工作流解析当前 lora 堆到编辑副本。 */
function loadSelectedFromWorkflow(): void {
    const settings = getSettings();
    const active = getActiveWorkflow(settings);
    selected = active ? readLoraStack(active.workflow, active.loraStackNodeId).map((e) => ({ ...e })) : [];
}

/** 把当前 selected 写回工作流并保存配置。 */
function persist(): void {
    const settings = getSettings();
    const active = getActiveWorkflow(settings);
    if (!active) {
        return;
    }
    const ok = writeLoraStack(
        active.workflow,
        active.loraStackNodeId,
        selected.map((l) => ({ ...l })),
    );
    if (!ok) {
        console.warn('[scu] 写回 lora 失败：工作流里没有 Lora堆 节点');
        return;
    }
    // active.workflow 是内存缓存里的对象，写回后整包落盘
    persistWorkflows(getWorkflows());
    onChanged?.();
}

/** 拉取 lora 列表（手动刷新）：先清掉旧的缩略图缓存，拉完覆盖写回 kv，缩略图之后按需重下。 */
async function doFetchLora(): Promise<void> {
    if (!rootEl) {
        return;
    }
    const statusEl = rootEl.querySelector('[data-scu-role="fetch-status"]') as HTMLElement | null;
    if (statusEl) {
        statusEl.textContent = ' · 拉取中…';
    }
    try {
        const settings = getSettings();
        const list = await fetchLoraList(settings.baseUrl);
        loraCache = list;
        cacheLoaded = true;
        // 缩略图跟着列表走：只删已不在列表里的 lora 的封面，列表内已有缓存的保留不重下，
        // 新增的 lora 由 fillThumbs 按需（滚动进视口）下载——不再整表清空。
        thumbGen++;
        const keep = new Set(list.map((i) => thumbKeyOf(i.file)));
        void pruneLoraThumbs(keep)
            .then(() => listLoraThumbKeys())
            .then((keys) => {
                thumbKeys = keys;
            })
            .catch((err) => console.warn('[scu] 清理 lora 缩略图失败:', err));
        // 大图缓存同样按新列表核对：只保留当前展示图对应的 key，过期/已删除 lora 的清掉
        const keepImgs = new Set<string>();
        for (const info of list) {
            const disp = displayImageOf(info);
            if (disp && /^https?:\/\//i.test(disp.url)) {
                keepImgs.add(loraImageKey(info.file, disp.url));
            }
        }
        void pruneLoraImages(keepImgs).catch((err) => console.warn('[scu] 清理 lora 大图缓存失败:', err));
        void saveLoraCache(list).catch((err) => console.warn('[scu] 写 lora 缓存失败:', err));
        render();
    } catch (err) {
        console.error('[scu] 拉取 lora 列表失败:', err);
        if (statusEl) {
            statusEl.textContent = ` · 拉取失败：${(err as Error).message}`;
        }
    }
}

/** 从 kv 载入缓存的 lora 列表（只做一次）。 */
async function ensureCacheLoaded(): Promise<void> {
    if (cacheLoaded) {
        return;
    }
    cacheLoaded = true;
    const cached = await loadLoraList();
    if (cached && Array.isArray(cached)) {
        loraCache = cached as unknown as LoraInfo[];
        thumbKeys = await listLoraThumbKeys();
        render();
    }
}

/** 切换候选选中状态（加入已选，默认启用）。 */
function addCandidate(file: string): void {
    if (selected.some((e) => e.lora === file)) {
        return;
    }
    selected.push({ lora: file, weight: 1, text_encoder_weight: 1, hidden: false });
    persist();
    render();
}


/** 打开 lora 大图：优先用本地缓存，没缓存先显示远程原图并在后台存一份。 */
async function openLoraImage(
    lora: string,
    url: string,
    civitaiUrl?: string,
    params?: LoraImageParams,
): Promise<void> {
    const name = shortName(lora);
    if (/^https?:\/\//i.test(url)) {
        const cached = await loadLoraImage(lora, url);
        if (cached) {
            openLoraThumbViewer(URL.createObjectURL(cached), civitaiUrl, params, name);
            return;
        }
        openLoraThumbViewer(url, civitaiUrl, params, name);
        void cacheLoraImageFromUrl(lora, url);
        return;
    }
    openLoraThumbViewer(url, civitaiUrl, params, name);
}

/** 绑定事件。 */
function bind(): void {
    if (!rootEl) {
        return;
    }
    const root = rootEl;

    root.addEventListener('click', (e) => {
        // 缩略图：先拦下，别让点击冒泡成「加入已选」
        const thumb = (e.target as HTMLElement).closest<HTMLElement>('[data-scu-role="thumb"]');
        if (thumb) {
            const lora = thumb.dataset.scuLora ?? '';
            const info = findInfo(lora);
            const disp = displayImageOf(info);
            // 优先用当前展示图的地址（与参数对应）；拿不到再退回缩略图来源/缩略图本身
            const url = disp?.url || thumb.dataset.scuThumbOk || thumbFallback.get(thumb) || '';
            if (url) {
                void openLoraImage(lora, url, thumb.dataset.scuCivitai || undefined, disp?.params);
            }
            return;
        }
        const target = (e.target as HTMLElement).closest<HTMLElement>('[data-scu-action], [data-scu-cand-file]');
        if (!target) {
            return;
        }
        const action = target.dataset.scuAction;
        if (action === 'refresh-lora') {
            void doFetchLora();
            return;
        }
        if (action === 'remove-lora') {
            const idx = Number(target.dataset.scuSelIndex);
            if (Number.isInteger(idx) && idx >= 0 && idx < selected.length) {
                selected.splice(idx, 1);
                persist();
                render();
            }
            return;
        }
        const candFile = target.dataset.scuCandFile;
        if (candFile) {
            addCandidate(candFile);
        }
    });

    root.addEventListener('change', (e) => {
        const el = e.target as HTMLInputElement;
        if (el.dataset.scuRole === 'folder-filter') {
            folderFilter = el.value;
            renderCandidateListOnly();
            return;
        }
        if (el.dataset.scuRole === 'hide-te-weight') {
            hideTeWeight = el.checked;
            try {
                window.localStorage.setItem(HIDE_TE_LS_KEY, hideTeWeight ? '1' : '0');
            } catch {
                // localStorage 不可用时只影响本次会话
            }
            render();
            return;
        }
        if (el.dataset.scuToggle === 'hidden') {
            const idx = Number(el.dataset.scuSelIndex);
            if (Number.isInteger(idx) && idx >= 0 && idx < selected.length) {
                selected[idx].hidden = !el.checked;
                persist();
                render();
            }
        }
    });

    root.addEventListener('input', (e) => {
        const el = e.target as HTMLInputElement;
        if (el.dataset.scuRole === 'filter') {
            filterText = el.value;
            renderCandidateListOnly();
            return;
        }
        const w = el.dataset.scuW;
        if (w === 'weight' || w === 'te') {
            const idx = Number(el.dataset.scuSelIndex);
            if (!Number.isInteger(idx) || idx < 0 || idx >= selected.length) {
                return;
            }
            const n = parseFloat(el.value);
            if (!Number.isFinite(n)) {
                return;
            }
            if (w === 'weight') {
                selected[idx].weight = n;
            } else {
                selected[idx].text_encoder_weight = n;
            }
            persist();
        }
    });

    // 拖拽排序：记录被拖的条目下标，拖动经过时实时换位（即时反馈），松手落盘。
    let dragFrom = -1;
    root.addEventListener('dragstart', (e) => {
        const item = (e.target as HTMLElement).closest<HTMLElement>('.scu-lora-selected-item');
        if (!item) {
            return;
        }
        dragFrom = Number(item.dataset.scuSelIndex);
        if (e.dataTransfer) {
            e.dataTransfer.effectAllowed = 'move';
            // Firefox 需要 setData 才会真正触发拖拽
            e.dataTransfer.setData('text/plain', String(dragFrom));
        }
        item.classList.add('scu-lora-dragging');
    });

    root.addEventListener('dragover', (e) => {
        if (dragFrom < 0) {
            return;
        }
        const over = (e.target as HTMLElement).closest<HTMLElement>('.scu-lora-selected-item');
        if (!over) {
            return;
        }
        // 拦下默认行为才能触发 drop
        e.preventDefault();
        if (e.dataTransfer) {
            e.dataTransfer.dropEffect = 'move';
        }
        const to = Number(over.dataset.scuSelIndex);
        if (!Number.isInteger(to) || to === dragFrom) {
            return;
        }
        const [moved] = selected.splice(dragFrom, 1);
        selected.splice(to, 0, moved);
        dragFrom = to;
        // 换位后重渲染，data-scu-sel-index 全部刷新
        render();
    });

    const endDrag = (): void => {
        if (dragFrom < 0) {
            return;
        }
        dragFrom = -1;
        persist();
        render();
    };
    root.addEventListener('dragend', endDrag);
    root.addEventListener('drop', (e) => {
        if (dragFrom >= 0) {
            e.preventDefault();
        }
    });
}

/**
 * 把 Lora 编辑界面内嵌挂到容器（折叠项内容）。
 * @param container 折叠项内的容器
 * @param changedCb 改动后通知外部刷新
 */
export function mountLoraInline(container: HTMLElement, changedCb?: () => void): void {
    rootEl = container;
    onChanged = changedCb ?? null;
    if (container.dataset.scuLoraBound !== '1') {
        bind();
        container.dataset.scuLoraBound = '1';
    }
    loadSelectedFromWorkflow();
    render();
    void ensureCacheLoaded();
}

