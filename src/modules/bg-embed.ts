/**
 * 接管酒馆「背景」抽屉（#backgrounds-button > #Backgrounds）。
 *
 * 做法参考「应用助手取代高级格式」：
 *   - 点背景图标（#backgrounds-drawer-toggle）展开的 #Backgrounds 里，
 *     默认显示本插件的设置面板；标签栏最右「背景」按钮切回原背景页。
 *   - 原背景页的全部子节点（bg-header-fixed / bg_tabs / form_bg_upload / bg-scroll-top）
 *     整体搬进一个背景视图容器，不删除，保证酒馆背景功能完好。
 *
 * 点背景图标本身 = 酒馆原生收起抽屉（整页关闭）。
 * 容器可能尚未渲染，轮询等待；幂等。
 */

import { mountEmbedded } from './panel';

const DRAWER_CONTENT_ID = 'Backgrounds';
const POLL_INTERVAL_MS = 300;
const MAX_WAIT_MS = 10000;

let injected = false;

export function injectBgEmbed(): void {
    if (injected) {
        return;
    }

    const tryInject = (): boolean => {
        const content = document.getElementById(DRAWER_CONTENT_ID);
        if (!content) {
            return false;
        }
        if (content.dataset.scuEmbedded === '1') {
            injected = true;
            return true;
        }

        const settingsView = document.createElement('div');
        settingsView.className = 'scu-settings-view';

        const bgView = document.createElement('div');
        bgView.className = 'scu-bg-view';
        bgView.style.display = 'none';

        // 原背景内容整体搬进背景视图（保持节点与事件绑定不变）
        while (content.firstChild) {
            bgView.appendChild(content.firstChild);
        }

        // 背景视图顶部加「返回设置」按钮
        const backBtn = document.createElement('button');
        backBtn.type = 'button';
        backBtn.className = 'scu-btn scu-bg-back';
        backBtn.innerHTML = '<i class="fa-solid fa-arrow-left"></i> 返回设置';
        bgView.insertBefore(backBtn, bgView.firstChild);

        content.appendChild(settingsView);
        content.appendChild(bgView);
        content.dataset.scuEmbedded = '1';

        const showSettings = (): void => {
            settingsView.style.display = '';
            bgView.style.display = 'none';
            mountEmbedded(settingsView, showBg);
        };
        const showBg = (): void => {
            settingsView.style.display = 'none';
            bgView.style.display = '';
        };

        backBtn.addEventListener('click', (e) => {
            e.preventDefault();
            showSettings();
        });

        // 首次进入即渲染设置面板，保证抽屉展开时内容已就绪
        mountEmbedded(settingsView, showBg);

        injected = true;
        return true;
    };

    if (tryInject()) {
        return;
    }

    const startedAt = Date.now();
    const timer = window.setInterval(() => {
        if (tryInject() || Date.now() - startedAt > MAX_WAIT_MS) {
            window.clearInterval(timer);
            if (!injected) {
                console.warn('[scu] 等待背景抽屉容器超时，未嵌入设置面板');
            }
        }
    }, POLL_INTERVAL_MS);
}
