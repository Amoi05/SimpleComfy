/**
 * 日志标签页：按日期统计生图数量。
 *
 * 数据来源：扫图片目录拿时间戳 + gallery.json 的 user/char。
 * 只做统计展示，不读写别的数据。
 *
 * 两种图（按钮切换）：
 * - 柱形图：一天一根，堆叠显示各 user×char 组合的贡献；
 * - 热力图：GitHub 年度贡献图风格，按年份翻页，格子深浅表示当天数量。
 *
 * 点柱子 / 格子 → 下方统计切成「当日明细」；点同一处或图表空白 → 回到全部。
 * 颜色按 user 在色环上均分，同 user 不同 char 靠色相/饱和度波动区分。
 */

import { jumpToGallery } from './gallery-ui';
import { loadHistory, loadStampOwnerMap } from './store';

interface DaySeries {
    /** 组合键 user×char → 该组合在这天的数量。 */
    byCombo: Record<string, number>;
    /** 该天总数。 */
    total: number;
}

/** 当前统计的分组维度：按 user 分卡片 / 按 char 分卡片。 */
type SortMode = 'user' | 'char';

/** 图表形态。 */
type ChartMode = 'bar' | 'heat';

let sortMode: SortMode = 'user';
let chartMode: ChartMode = 'bar';

/** 热力图当前显示的年份。 */
let heatYear = new Date().getFullYear();

/** 当前选中的日期（YYYY-MM-DD）；空串 = 显示全部。 */
let selectedDay = '';

/** 统计结果缓存（选日/切换只改渲染，不重扫盘）。 */
let cachedDays: Map<string, DaySeries> | null = null;

/** 图表横向滚动位置（重渲染后恢复，避免点柱子/格子后跳回开头）。 */
const chartScroll = { bar: 0, heat: 0 };

/** 全部组合列表（缓存，用于配色分配）。 */
let cachedCombos: string[] = [];

function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

/** 日期格式化成 YYYY-MM-DD（排序键）。 */
function dayKey(ts: number): string {
    const d = new Date(ts);
    const pad = (n: number) => String(n).padStart(2, '0');
    return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

/** 从组合键拆出 user / char。 */
function splitCombo(combo: string): { user: string; char: string } {
    const idx = combo.indexOf('×');
    if (idx < 0) {
        return { user: combo, char: '' };
    }
    return { user: combo.slice(0, idx), char: combo.slice(idx + 1) };
}

/** 字符串取稳定哈希。 */
function hashNum(s: string, seed: number, mod: number): number {
    let h = seed;
    for (let i = 0; i < s.length; i++) {
        h = (h * 31 + s.charCodeAt(i)) % 100003;
    }
    return h % mod;
}

/** 当前活跃的 user 列表（按名字排序后均分色环）。 */
let hueUsers: string[] = [];

/** 重新计算 user → hue 的均分表。组合集合变化时调用。 */
function rebuildHues(combos: string[]): void {
    const users = new Set<string>();
    for (const c of combos) {
        users.add(splitCombo(c).user || '未知user');
    }
    hueUsers = [...users].sort((a, b) => a.localeCompare(b, 'zh-Hans-CN'));
}

/**
 * 组合颜色：user 在色环上均分拿基础色，char 在此基础上做较大波动。
 *
 * - userCount 决定均分步长；只有一个 user 时也给它一个固定色，避免全一样。
 * - 同 user 不同 char：色相 ±35°、饱和度 40%~85%、明度 40%~62% 抖动
 *   （由 char 名字稳定哈希决定），保证同组内也能一眼分开。
 */

function comboColor(combo: string): string {
    const { user, char } = splitCombo(combo);
    const u = user || '未知user';

    const idx = hueUsers.indexOf(u);
    const n = Math.max(hueUsers.length, 1);

    // User 基础色相：均匀分布色环
    const baseHue = idx >= 0
        ? (idx * 360) / n
        : hashNum(u, 7, 360);

    // Char 只进行轻微色相波动：±10°
    const dHue = char
        ? hashNum(char, 17, 21) - 10
        : 0;

    // 柔和糖果色：降低饱和度
    const sat = char
        ? 48 + hashNum(char, 29, 13)  // 48~61%
        : 54;

    // 提高明度，保持轻盈感
    const light = char
        ? 65 + hashNum(char, 41, 20)  // 72~80%
        : 76;

    const hue = ((baseHue + dHue) % 360 + 360) % 360;

    return `hsl(${hue}, ${sat}%, ${light}%)`;
}


/** 统计每天每组合的数量。历史全部图：现存（gallery）+ 已不在的（history 墓碑）。 */
async function collectStats(): Promise<Map<string, DaySeries>> {
    const comboOf = (user: string, char: string): string => `${user || '未知user'}×${char || '未知角色'}`;
    const owner = new Map<number, string>();
    const present = await loadStampOwnerMap();
    for (const [stamp, o] of present) {
        owner.set(stamp, comboOf(o.user, o.char));
    }
    const history = await loadHistory();
    for (const [key, h] of Object.entries(history)) {
        const stamp = Number(key);
        if (Number.isFinite(stamp)) {
            owner.set(stamp, comboOf(h.user, h.char));
        }
    }
    const days = new Map<string, DaySeries>();
    for (const [stamp, combo] of owner) {
        const day = dayKey(stamp);
        let series = days.get(day);
        if (!series) {
            series = { byCombo: {}, total: 0 };
            days.set(day, series);
        }
        series.byCombo[combo] = (series.byCombo[combo] ?? 0) + 1;
        series.total += 1;
    }
    return days;
}

/** 渲染图表 + 统计卡片。数据已在缓存里时只重画，不重扫盘。 */
async function renderChart(container: HTMLElement): Promise<void> {
    if (!cachedDays) {
        cachedDays = await collectStats();
        const set = new Set<string>();
        for (const s of cachedDays.values()) {
            for (const c of Object.keys(s.byCombo)) {
                set.add(c);
            }
        }
        cachedCombos = [...set].sort();
        rebuildHues(cachedCombos);
    }
    const days = cachedDays;
    if (days.size === 0) {
        container.innerHTML = '<div class="scu-empty">还没有生成记录</div>';
        return;
    }
    container.innerHTML = `
        <div class="scu-chart-panel${chartMode === 'bar' ? ' scu-chart-panel-bar' : ''}">
            <div class="scu-chart-top">
                <div class="scu-chart-head-left" data-scu-role="chart-head-left">${chartMode === 'heat' ? heatHeadHtml() : ''}</div>
                <div class="scu-chart-switch">
                    ${chartSwitchBtn('bar', '柱形图')}
                    ${chartSwitchBtn('heat', '热力图')}
                </div>
            </div>
            <div data-scu-role="chart-body">${chartMode === 'heat' ? heatHtml(days) : barHtml(days)}</div>
        </div>
        <div class="scu-log-toolbar">
            <span class="scu-hint" data-scu-role="log-title">${selectedDay ? `${escapeHtml(selectedDay)} 当日统计` : '统计'}</span>
            ${selectedDay ? '<button class="scu-btn scu-btn-sm scu-log-back" data-scu-action="log-back">显示全部</button>' : ''}
            <span class="scu-spacer"></span>
            ${sortBtnsHtml()}
        </div>
        <div class="scu-log-cards" data-scu-role="log-cards">${cardsHtml(days)}</div>
    `;
    restoreChartScroll(container);
}

/** 渲染后恢复图表的横向滚动位置（避免点柱子/格子后跳回开头）。 */
function restoreChartScroll(container: HTMLElement): void {
    const bars = container.querySelector<HTMLElement>('.scu-chart-bars');
    if (bars) {
        bars.scrollLeft = chartScroll.bar;
        bars.addEventListener('scroll', () => {
            chartScroll.bar = bars.scrollLeft;
        }, { passive: true });
    }
    const heatBody = container.querySelector<HTMLElement>('.scu-heat-wrap');
    if (heatBody) {
        heatBody.scrollLeft = chartScroll.heat;
        heatBody.addEventListener('scroll', () => {
            chartScroll.heat = heatBody.scrollLeft;
        }, { passive: true });
    }
}

/** 热力图头部（翻年按钮 + 年份），单独渲染以便和切换按钮同行。 */
function heatHeadHtml(): string {
    return `
        <button class="scu-btn scu-btn-icon" data-scu-action="heat-prev" title="上一年"><i class="fa-solid fa-chevron-left"></i></button>
        <span class="scu-heat-year">${heatYear}</span>
        <button class="scu-btn scu-btn-icon" data-scu-action="heat-next" title="下一年"><i class="fa-solid fa-chevron-right"></i></button>
    `;
}

/** 图表切换按钮（无背景无边框的 SVG 图标）。 */
const CHART_BAR_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 20V10"/><path d="M10 20V4"/><path d="M16 20v-7"/><path d="M22 20H2"/></svg>';
const CHART_HEAT_ICON =
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="5" height="5" rx="1"/><rect x="10" y="3" width="5" height="5" rx="1"/><rect x="17" y="3" width="4" height="5" rx="1"/><rect x="3" y="10" width="5" height="5" rx="1"/><rect x="10" y="10" width="5" height="5" rx="1"/><rect x="17" y="10" width="4" height="5" rx="1"/><rect x="3" y="17" width="5" height="4" rx="1"/><rect x="10" y="17" width="5" height="4" rx="1"/></svg>';

function chartSwitchBtn(m: ChartMode, title: string): string {
    const icon = m === 'heat' ? CHART_HEAT_ICON : CHART_BAR_ICON;
    return `<button class="scu-chart-switch-btn${chartMode === m ? ' scu-chart-switch-active' : ''}" data-scu-action="chart-mode" data-scu-chart="${m}" title="${title}">${icon}</button>`;
}

/** 排序按钮组：按 user / 按 char（两种都是按数量从高到低排卡片）。 */
function sortBtnsHtml(): string {
    return ([['user', '按user'], ['char', '按char']] as Array<[SortMode, string]>)
        .map(([m, label]) => {
            return `<button class="scu-btn scu-btn-sm scu-log-sort${sortMode === m ? ' scu-log-sort-active' : ''}" data-scu-action="log-sort" data-scu-sort="${m}">${label}</button>`;
        })
        .join('');
}

/** 柱形图 HTML（一天一根，堆叠组合；年份线只画在柱子那排，数字在柱子顶部）。 */
function barHtml(days: Map<string, DaySeries>): string {
    const keys = [...days.keys()].sort();
    const maxTotal = Math.max(...keys.map((k) => days.get(k)!.total), 1);
    const isNewYear: boolean[] = keys.map((k, i) => i === 0 || k.slice(0, 4) !== keys[i - 1].slice(0, 4));
    const bars = keys
        .map((k, i) => {
            const s = days.get(k)!;
            const heightPct = Math.round((s.total / maxTotal) * 100);
            const segs = Object.entries(s.byCombo)
                .sort((a, b) => b[1] - a[1])
                .map(([combo, count]) => {
                    const segPct = s.total ? (count / s.total) * 100 : 0;
                    return `<div class="scu-bar-seg" style="height:${segPct}%;background:${comboColor(combo)}" title="${escapeHtml(combo)}：${count}"></div>`;
                })
                .join('');
            const newYear = isNewYear[i];
            const yearLabel = newYear ? `<span class="scu-bar-year-label">${escapeHtml(k.slice(0, 4))}</span>` : '';
            const active = k === selectedDay ? ' scu-bar-col-active' : '';
            // 数字跟 stack 一起靠底对齐、放在 stack 上方（贴在柱子顶部）
            return `
                <div class="scu-bar-col${active}" data-scu-action="log-pick" data-scu-day="${k}" title="${k}：共 ${s.total} 张">
                    ${yearLabel}
                    <div class="scu-bar-grow">
                        <div class="scu-bar-total">${s.total}</div>
                        <div class="scu-bar-stack${newYear ? ' scu-bar-stack-year' : ''}" style="height:${heightPct}%">${segs}</div>
                    </div>
                    <div class="scu-bar-day">${escapeHtml(k.slice(5))}</div>
                </div>
            `;
        })
        .join('');
    return `<div class="scu-chart-wrap" data-scu-role="chart-blank"><div class="scu-chart-bars">${bars}</div></div>`;
}

/** 热力图 HTML（GitHub 年度贡献图：竖列周日~周六，横排月份，按年翻页，1 张=1% 透明度）。 */
function heatHtml(days: Map<string, DaySeries>): string {
    const year = heatYear;
    const first = new Date(year, 0, 1);
    const start = new Date(first);
    start.setDate(start.getDate() - start.getDay());
    const last = new Date(year, 11, 31);
    const end = new Date(last);
    end.setDate(end.getDate() + (6 - end.getDay()));

    const monthNames = ['1月', '2月', '3月', '4月', '5月', '6月', '7月', '8月', '9月', '10月', '11月', '12月'];
    const dayNames = ['日', '一', '二', '三', '四', '五', '六'];

    const weeks: Date[][] = [];
    const cur = new Date(start);
    let week: Date[] = [];
    while (cur <= end) {
        week.push(new Date(cur));
        if (week.length === 7) {
            weeks.push(week);
            week = [];
        }
        cur.setDate(cur.getDate() + 1);
    }
    if (week.length) {
        weeks.push(week);
    }

    const monthLabels: string[] = [];
    let lastMonth = -1;
    for (const w of weeks) {
        let labelMonth = -1;
        for (const d of w) {
            if (d.getFullYear() === year && d.getMonth() !== lastMonth) {
                labelMonth = d.getMonth();
                lastMonth = d.getMonth();
                break;
            }
        }
        monthLabels.push(labelMonth >= 0 ? monthNames[labelMonth] : '');
    }

    const cols = weeks
        .map((w) => {
            const cells = w
                .map((d) => {
                    if (d.getFullYear() !== year) {
                        return `<div class="scu-heat-cell scu-heat-cell-out"></div>`;
                    }
                    const key = dayKey(d.getTime());
                    const n = days.get(key)?.total ?? 0;
                    const alpha = Math.min(n / 50, 1);
                    const active = key === selectedDay ? ' scu-heat-cell-active' : '';
                    const style = n > 0 ? `background:rgba(var(--scu-heat-rgb), ${alpha.toFixed(3)})` : '';
                    return `<div class="scu-heat-cell${active}" style="${style}" data-scu-action="log-pick" data-scu-day="${key}" title="${key}：${n} 张"></div>`;
                })
                .join('');
            return `<div class="scu-heat-col">${cells}</div>`;
        })
        .join('');

    const monthRow = monthLabels.map((m) => `<span class="scu-heat-month-label">${m}</span>`).join('');

    return `
        <div class="scu-heat-wrap">
            <div class="scu-heat-body">
                <div class="scu-heat-days">${dayNames.map((d) => `<span class="scu-heat-day-label">${d}</span>`).join('')}</div>
                <div class="scu-heat-grid-wrap">
                    <div class="scu-heat-months">${monthRow}</div>
                    <div class="scu-heat-grid">${cols}</div>
                </div>
            </div>
        </div>
    `;
}

/**
 * 统计卡片 HTML。
 *
 * - 全局：按 sortMode 分组，条目显示总量（总计不可点）。
 * - 当日：只统计 selectedDay 的数据，条目显示当天数量，「总计」可点跳图库当天。
 *
 * 卡片第一行是 user / char 分组名（可点跳个人），下面列该组内组合（可点跳组合）。
 */
function cardsHtml(days: Map<string, DaySeries>): string {
    // 组合 → 数量（全局累加，或只算选中那天）
    const totals: Record<string, number> = {};
    if (selectedDay) {
        const s = days.get(selectedDay);
        if (s) {
            for (const [c, n] of Object.entries(s.byCombo)) {
                totals[c] = n;
            }
        }
    } else {
        for (const s of days.values()) {
            for (const [c, n] of Object.entries(s.byCombo)) {
                totals[c] = (totals[c] ?? 0) + n;
            }
        }
    }
    const entries = Object.entries(totals);
    if (!entries.length) {
        return '<div class="scu-empty">这一天没有生成记录</div>';
    }
    const totalAll = entries.reduce((acc, [, n]) => acc + n, 0);
    const dateAttr = selectedDay ? ` data-scu-date="${escapeHtml(selectedDay)}"` : '';

    // 按分组维度分组：按 user 分 → 卡片标题是 user，卡片里列 char；反之亦然
    const groups = new Map<string, Array<[string, number]>>();
    for (const [combo, n] of entries) {
        const { user, char } = splitCombo(combo);
        const key = sortMode === 'char' ? char || '未知角色' : user || '未知user';
        let arr = groups.get(key);
        if (!arr) {
            arr = [];
            groups.set(key, arr);
        }
        arr.push([combo, n]);
    }
    // 卡片按组总量从高到低排
    const groupList = [...groups.entries()].sort((a, b) => {
        const sa = a[1].reduce((acc, [, n]) => acc + n, 0);
        const sb = b[1].reduce((acc, [, n]) => acc + n, 0);
        return sb - sa || a[0].localeCompare(b[0], 'zh-Hans-CN');
    });

    const cards = groupList
        .map(([groupName, list]) => {
            list.sort((a, b) => b[1] - a[1]);
            const groupTotal = list.reduce((acc, [, n]) => acc + n, 0);
            // 卡片标题就是分组名，点它 = 只筛该 user（或该 char）
            const jumpUser = sortMode === 'user' ? (groupName === '未知user' ? '' : groupName) : '';
            const jumpChar = sortMode === 'char' ? (groupName === '未知角色' ? '' : groupName) : '';
            const totalAttr = selectedDay
                ? ` scu-log-card-click" data-scu-action="log-jump" data-scu-user="${escapeHtml(jumpUser)}" data-scu-char="${escapeHtml(jumpChar)}"${dateAttr}`
                : '';
            // 行内只显示「另一个维度」的名字，不重复卡片标题
            const comboRows = list
                .map(([combo, n]) => {
                    const { user, char } = splitCombo(combo);
                    const label = sortMode === 'user' ? char || '未知角色' : user || '未知user';
                    return `
                        <div class="scu-log-combo scu-log-card-click" data-scu-action="log-jump" data-scu-user="${escapeHtml(user)}" data-scu-char="${escapeHtml(char)}"${dateAttr} title="在图库中查看该组合">
                            <i class="scu-log-dot" style="background:${comboColor(combo)}"></i>
                            <span class="scu-log-combo-name">${escapeHtml(label)}</span>
                            <span class="scu-log-combo-count">${n} 张</span>
                        </div>
                    `;
                })
                .join('');
            return `
                <div class="scu-log-card">
                    <div class="scu-log-card-head${selectedDay ? ' scu-log-card-click' : ''}"${totalAttr} title="${selectedDay ? '在图库中查看这一天' : ''}">
                        <span class="scu-log-card-title">${escapeHtml(groupName)}</span>
                        <span class="scu-log-card-total">总计 ${groupTotal}</span>
                    </div>
                    <div class="scu-log-card-body">${comboRows}</div>
                </div>
            `;
        })
        .join('');

    const summary = `<div class="scu-log-summary">${selectedDay ? `${escapeHtml(selectedDay)}` : '全部'} · 共 ${totalAll} 张</div>`;
    return summary + cards;
}

/** 把日志页挂到指定容器，并绑定切换 / 排序 / 选日 / 跳转交互。 */
export function mountLog(container: HTMLElement): void {
    container.innerHTML = '<div class="scu-empty">统计中…</div>';
    // 每次重新挂载都重扫一次，保证新生成的图能出来
    cachedDays = null;
    const rerender = (): void => {
        void renderChart(container).catch((err) => {
            console.error('[scu] 统计失败:', err);
            container.innerHTML = '<div class="scu-empty">统计失败</div>';
        });
    };
    container.addEventListener('click', (ev) => {
        const el = (ev.target as HTMLElement).closest<HTMLElement>('[data-scu-action]');
        if (!el) {
            // 点在柱形图空白区域 = 返回全部
            if ((ev.target as HTMLElement).closest('[data-scu-role="chart-blank"]') && selectedDay) {
                selectedDay = '';
                rerender();
            }
            return;
        }
        const action = el.dataset.scuAction;
        if (action === 'chart-mode') {
            const m = el.dataset.scuChart as ChartMode | undefined;
            if (m && m !== chartMode) {
                chartMode = m;
                rerender();
            }
            return;
        }
        if (action === 'log-sort') {
            const m = el.dataset.scuSort as SortMode | undefined;
            if (m && m !== sortMode) {
                sortMode = m;
                rerender();
            }
            return;
        }
        if (action === 'log-pick') {
            const day = el.dataset.scuDay ?? '';
            // 点同一个 = 取消选中，回到全部
            selectedDay = selectedDay === day ? '' : day;
            rerender();
            return;
        }
        if (action === 'log-back') {
            selectedDay = '';
            rerender();
            return;
        }
        if (action === 'heat-prev') {
            heatYear -= 1;
            rerender();
            return;
        }
        if (action === 'heat-next') {
            heatYear += 1;
            rerender();
            return;
        }
        if (action === 'log-jump') {
            const user = el.dataset.scuUser ?? '';
            const char = el.dataset.scuChar ?? '';
            const date = el.dataset.scuDate ?? '';
            jumpToGallery(user, char, date);
            return;
        }
    });
    rerender();
}
