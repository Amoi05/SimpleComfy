/**
 * 排队标签页：显示所有生成任务，支持单条取消 / 取消排队 / 取消全部。
 */

import { cancelAll, cancelQueued, cancelTask, clearFinished, subscribe, type GenTask } from './generation';

function escapeHtml(s: string): string {
    return s.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] as string));
}

const STATUS_LABEL: Record<GenTask['status'], string> = {
    queued: '排队中',
    running: '生成中',
    done: '已完成',
    failed: '失败',
    canceled: '已取消',
};

/** 把秒数格式化为「Xs」/「Xm Ys」/「Xh Ym」。 */
function formatElapsed(sec: number): string {
    if (!Number.isFinite(sec) || sec < 0) {
        return '';
    }
    const s = Math.round(sec);
    if (s < 60) {
        return `${s}s`;
    }
    const m = Math.floor(s / 60);
    const rs = s % 60;
    if (m < 60) {
        return rs ? `${m}m ${rs}s` : `${m}m`;
    }
    const h = Math.floor(m / 60);
    const rm = m % 60;
    return rm ? `${h}h ${rm}m` : `${h}h`;
}

/** 渲染任务列表 HTML。 */
function tasksHtml(list: GenTask[]): string {
    const active = list.filter((t) => t.status === 'queued' || t.status === 'running');
    const finished = list.filter((t) => t.status === 'done' || t.status === 'failed' || t.status === 'canceled');

    const row = (t: GenTask) => {
        const p = t.prompt.replace(/\s+/g, ' ').slice(0, 60);
        const canCancel = t.status === 'queued' || t.status === 'running';
        const note = t.error ? `<span class="scu-hint scu-err">${escapeHtml(t.error)}</span>` : '';
        const time = new Date(t.createdAt).toLocaleTimeString();
        // 耗时：只对真正开始生成过（有 startedAt）的已结束任务标注
        const isFinished = t.status === 'done' || t.status === 'failed' || t.status === 'canceled';
        let elapsed = '';
        if (isFinished && t.startedAt) {
            const end = t.finishedAt ?? Date.now();
            const text = formatElapsed((end - t.startedAt) / 1000);
            if (text) {
                elapsed = `<span class="scu-hint scu-queue-elapsed">耗时 ${text}</span>`;
            }
        }
        return `
            <div class="scu-queue-row scu-queue-${t.status}">
                <span class="scu-queue-status">${STATUS_LABEL[t.status]}</span>
                <span class="scu-queue-prompt" title="${escapeHtml(t.prompt)}">${escapeHtml(p)}</span>
                <span class="scu-hint">${time}</span>
                ${elapsed}
                ${note}
                <span class="scu-spacer"></span>
                ${canCancel ? `<button class="scu-btn scu-btn-mini scu-btn-danger" data-scu-action="cancel-task" data-scu-task-id="${escapeHtml(t.id)}">取消</button>` : ''}
            </div>
        `;
    };

    const activeHtml = active.length ? active.map(row).join('') : '<div class="scu-empty">没有进行中的任务</div>';
    const finishedHtml = finished.length ? finished.map(row).join('') : '';

    return `
        <div class="scu-queue-toolbar">
            <button class="scu-btn" data-scu-action="cancel-queued">取消排队</button>
            <button class="scu-btn scu-btn-danger" data-scu-action="cancel-all">取消全部（打断生成）</button>
            <span class="scu-spacer"></span>
            <button class="scu-btn" data-scu-action="clear-finished">清除已结束</button>
        </div>
        <div class="scu-queue-section">
            <div class="scu-section-title">进行中</div>
            ${activeHtml}
        </div>
        ${finished.length ? `<div class="scu-queue-section"><div class="scu-section-title">已结束</div>${finishedHtml}</div>` : ''}
    `;
}

let unsub: (() => void) | null = null;
let containerEl: HTMLElement | null = null;

/** 把排队页挂到指定容器，并订阅队列变化。 */
export function mountQueue(container: HTMLElement): void {
    unmountQueue();
    containerEl = container;
    unsub = subscribe((list) => {
        if (containerEl === container) {
            container.innerHTML = tasksHtml(list);
        }
    });
}

/** 卸载排队页订阅。 */
export function unmountQueue(): void {
    unsub?.();
    unsub = null;
    containerEl = null;
}

/** 处理排队页的点击事件。返回是否已处理。 */
export function handleQueueAction(action: string | undefined, target: HTMLElement): boolean {
    if (action === 'cancel-queued') {
        cancelQueued();
        return true;
    }
    if (action === 'cancel-all') {
        void cancelAll();
        return true;
    }
    if (action === 'clear-finished') {
        clearFinished();
        return true;
    }
    if (action === 'cancel-task') {
        const id = target.dataset.scuTaskId;
        if (id) {
            void cancelTask(id);
        }
        return true;
    }
    return false;
}
