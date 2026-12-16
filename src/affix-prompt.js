/**
 * affix-prompt 的纯函数状态机（无副作用，方便单测）。
 *
 * 行为对照 pi-affix-prompt（hellokidder/affix-prompt，MIT）的 state-machine.ts：
 *   - 触顶即剥落：st ≥ start 后 h = st − start（吸顶条 = 消息滚出屏幕部分的副本），
 *     到 H（消息高）全高吸顶；maxRows > 0 时 pin 封顶在 maxRows。
 *   - 前进接管：st ≥ 下一条.start —— 下一条触顶即接管。
 *   - 后退交回：st < 当前.start（带 takeoverDrop 迟滞）才交回上一条。
 *   - 怪物 prompt 封顶：h ≤ totalSpace − MIN_TRANSCRIPT_ROWS（给 transcript 保底 2 行）。
 *
 * 坐标：st = 转录区顶部在 body 行数组里的下标（0 = 最上面）；
 * spans = 用户消息占用的 [start, end) 行区间（body 行坐标）。
 */

/** 怪物 prompt 封顶时给 transcript 保底的行数 */
export const MIN_TRANSCRIPT_ROWS = 2

/**
 * 冷启动重锚定：给定当前 st，直接推导 active（= 最后一条 start ≤ st 的消息，0 = none）。
 * 用于 reload / 开关切换后首次索引重建，避免逐帧级联导致 pin 在多条消息间乱窜。
 */
export function anchorAffixActive(st, spans) {
  let a = 0
  for (let i = 0; i < spans.length; i++) {
    if (st >= spans[i].start) a = i + 1
    else break
  }
  return a
}

/**
 * 统一模型目标派生：状态机 + 高度。
 * @param st 当前 scrollTop（转录区顶部在 body 行数组的下标）
 * @param viewportHeight 转录视口高度（不含吸顶条，上一帧）
 * @param renderedHeight 吸顶条上一帧实际渲染高度
 * @param spans 用户消息区间表
 * @param active 当前 active（0 = none，k = spans[k-1]）
 * @param takeoverDrop 最近一次前进接管的 pin 高度跳变幅度（迟滞用）
 * @param maxRows 缩略内容行数上限：0 = 完整模式
 * @returns {{ active: number, height: number }}
 */
export function deriveAffixTarget(st, viewportHeight, renderedHeight, spans, active, takeoverDrop = 0, maxRows = 0) {
  let nextActive = active
  if (spans.length === 0) {
    nextActive = 0
  } else if (nextActive === 0) {
    if (st >= spans[0].start) nextActive = 1
  } else {
    if (nextActive > spans.length) nextActive = spans.length
    const msg = spans[nextActive - 1]
    if (msg) {
      // 后退交回：滚回消息顶部（active ≥ 2 时带 takeoverDrop 迟滞）
      if (st < msg.start && (nextActive === 1 || st < msg.start - takeoverDrop)) {
        nextActive -= 1
      } else if (nextActive < spans.length) {
        const next = spans[nextActive]
        if (st >= next.start) nextActive += 1
      }
    } else {
      nextActive = 0
    }
  }

  let height = 0
  if (nextActive >= 1 && nextActive <= spans.length) {
    const msg = spans[nextActive - 1]
    const H = msg.end - msg.start
    let h = Math.max(0, Math.min(st - msg.start, H))
    if (maxRows > 0) h = Math.min(h, maxRows + 2)
    // 怪物 prompt 保护（用「总空间 − 保底」→ 稳定，不自指）
    const totalSpace = viewportHeight + renderedHeight
    h = Math.max(0, Math.min(h, totalSpace - MIN_TRANSCRIPT_ROWS))
    height = Math.floor(h)
  }
  return { active: nextActive, height }
}
