import './style.css';
import { onReady } from './modules/st';
import { injectBgEmbed } from './modules/bg-embed';
import { initChatRender } from './modules/chat-render';
import { ensureWorkflowsLoaded } from './modules/config';

/**
 * 插件入口：
 *   - 接管「背景」抽屉（backgrounds-button），默认显示文生图设置面板；
 *   - 正文里的 image###…### 标记渲染成生成槽位。
 * 所有错误只记日志，绝不冒泡。
 */
async function init(): Promise<void> {
    try {
        // 先把工作流从 kv 载入内存（首次会把 settings.json 旧数据迁移过去）
        await ensureWorkflowsLoaded();
        injectBgEmbed();
        initChatRender();
        console.log('[scu] SimpleComfy 已加载，入口在背景抽屉');
    } catch (err) {
        console.error('[scu] 初始化失败:', err);
    }
}

onReady(() => {
    void init();
});


