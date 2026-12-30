/**
 * 数字输入框的 Ctrl + 滚轮微调。
 * 在 root 上委托 wheel：命中 input[type="number"] 且按住 Ctrl 才拦截，
 * 按 step 增减并派发 input / change，让现有的保存/刷新逻辑照常触发。
 */
export function bindNumberWheel(root: HTMLElement): void {
    root.addEventListener(
        'wheel',
        (ev) => {
            if (!ev.ctrlKey) {
                return;
            }
            const input = (ev.target as HTMLElement).closest('input[type="number"]') as HTMLInputElement | null;
            if (!input || input.disabled || input.readOnly) {
                return;
            }
            ev.preventDefault();
            ev.stopPropagation();
            const rawStep = parseFloat(input.step);
            const step = Number.isFinite(rawStep) && rawStep > 0 ? rawStep : 1;
            const cur = parseFloat(input.value);
            const min = parseFloat(input.min);
            const max = parseFloat(input.max);
            const base = Number.isFinite(cur) ? cur : Number.isFinite(min) ? min : 0;
            let next = base + (ev.deltaY < 0 ? step : -step);
            if (Number.isFinite(min)) {
                next = Math.max(min, next);
            }
            if (Number.isFinite(max)) {
                next = Math.min(max, next);
            }
            next = parseFloat(next.toPrecision(12));
            input.value = String(next);
            input.dispatchEvent(new Event('input', { bubbles: true }));
            input.dispatchEvent(new Event('change', { bubbles: true }));
        },
        { passive: false },
    );
}
