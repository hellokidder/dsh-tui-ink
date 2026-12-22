/**
 * JSDoc 类型：宿主 Cordis ctx 与 UI 边界用到的载荷形状（无运行时代码）。
 */

/**
 * @typedef {Object} DshHostContext
 * @property {<T=unknown>(key: string) => T | undefined} get
 * @property {(name: string, handler: (...args: unknown[]) => unknown) => () => void} on
 * @property {(fn: () => void | (() => void), label?: string) => void} [effect]
 * @property {unknown} [agents]
 * @property {{ info?: (msg: string) => void }} [logger]
 * @property {unknown} [reflect]
 */

/**
 * 会话日志事件（session/event、observe 读指针）。
 * @typedef {Object} SessionEvent
 * @property {string} type
 * @property {number} [seq]
 * @property {number} [time]
 * @property {Record<string, unknown>} [data]
 */

/**
 * renderFrame / paint 一帧的返回值。
 * @typedef {Object} RenderFrameResult
 * @property {string[]} lines - 含标题、正文、输入区、页脚的整屏行
 * @property {{ row: number, col: number } | null} cursor
 */

export {}