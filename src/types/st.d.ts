/**
 * TauriTavern / SillyTavern 共享的最小全局类型声明。
 *
 * 为什么不沿用官方模板的 globals.d.ts？
 * 官方写法是 import '../../../../public/global' 与 import '../../../../global'，
 * 依赖酒馆仓库内的类型文件。在 TauriTavern 里这两个路径不存在（tsc 实测解析结果为 undefined），
 * 且官方那套把 extension_settings / eventSource / event_types / saveSettingsDebounced
 * 声明为 window 裸全局，而 TauriTavern 实测这些在 window 上都是 undefined，
 * 只有 SillyTavern.getContext() 里才有。照抄会导致编译通过、运行期静默失效。
 *
 * 因此这里只声明「两平台都真实存在」的东西：
 *   - window.SillyTavern.getContext()  两平台均存在（TT 已实测）
 *   - window.toastr                    两平台均存在（TT 已实测）
 * 其余能力一律经 getContext() 拿，见 src/st/context.ts。
 *
 * 需要新全局时，请在本文件按需追加，不要整体搬 ST 的全量声明。
 */

export {};

declare global {
    /** TauriTavern 宿主 API 全局对象（仅 TauriTavern 存在，SillyTavern 下为 undefined）。 */
    interface TauriTavernGlobal {
        /** 宿主就绪 Promise；SillyTavern 下不存在，因此可选。 */
        ready?: Promise<unknown>;
        /** 宿主 API 命名空间，具体子 API 按需在使用处收窄。 */
        api?: Record<string, unknown>;
    }

    /** 酒馆自带通知组件，两平台均存在。 */
    interface ToastrLike {
        info?: (message: string, title?: string, options?: Record<string, unknown>) => void;
        success?: (message: string, title?: string, options?: Record<string, unknown>) => void;
        warning?: (message: string, title?: string, options?: Record<string, unknown>) => void;
        error?: (message: string, title?: string, options?: Record<string, unknown>) => void;
    }

    /** 单条聊天消息。字段按酒馆实际数据只声明用得到的部分。 */
    interface StChatMessage {
        name?: string;
        is_user?: boolean;
        is_system?: boolean;
        role?: 'system' | 'user' | 'assistant';
        mes?: string;
        send_date?: string | number;
        swipe_id?: number;
        extra?: Record<string, unknown>;
    }

    interface StEventSource {
        on: (event: string, handler: (...args: unknown[]) => void) => void;
        off?: (event: string, handler: (...args: unknown[]) => void) => void;
        once?: (event: string, handler: (...args: unknown[]) => void) => void;
        emit?: (event: string, ...args: unknown[]) => void;
    }

    /**
     * getContext() 返回的上下文。
     * 只列本插件会用到的字段，并且全部可选——不同版本/平台提供的字段并不完全一致，
     * 全部标可选可以强制调用方判空。
     */
    interface StContext {
        chat?: StChatMessage[];
        chatId?: string | null;
        characterId?: string | number;
        name1?: string;
        name2?: string;
        characters?: unknown[];
        groups?: unknown[];
        extensionSettings?: Record<string, unknown>;
        chatMetadata?: Record<string, unknown>;
        eventSource?: StEventSource;
        eventTypes?: Record<string, string>;
        event_types?: Record<string, string>;
        saveSettingsDebounced?: () => void;
        saveMetadataDebounced?: () => void;
        saveMetadata?: () => void;
        saveChat?: () => Promise<void> | void;
        updateMessageBlock?: (i: number) => void;
        Popup?: Record<string, unknown>;
        callPopup?: (text: string, type?: unknown, ...args: unknown[]) => Promise<unknown>;
        [key: string]: unknown;
    }

    interface SillyTavernGlobal {
        /** 取上下文；插件所有 ST 能力都应从这里拿。 */
        getContext: () => StContext;
    }

    interface Window {
        /** 酒馆前端主入口，两平台均存在。 */
        SillyTavern?: SillyTavernGlobal;
        /** TauriTavern 宿主对象，SillyTavern 下为 undefined。 */
        __TAURITAVERN__?: TauriTavernGlobal;
        toastr?: ToastrLike;
    }
}

// 便于其他模块以 import type 方式引用
// （declare global 内部的接口不能被直接 import，需要在这里转一次）。
export type StContext = globalThis.StContext;
export type StChatMessage = globalThis.StChatMessage;
export type StEventSource = globalThis.StEventSource;
export type SillyTavernGlobal = globalThis.SillyTavernGlobal;
export type ToastrLike = globalThis.ToastrLike;
export type TauriTavernGlobal = globalThis.TauriTavernGlobal;
