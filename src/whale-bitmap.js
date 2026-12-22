/**
 * 位图鲸鱼：Kitty / iTerm2 图形协议路径（pi-tui renderImage）。
 * 时间轴与 {@link ./whale.js} 的 SOURCE 一致；无图形能力时由 paintWhale 退回 Braille。
 */
import { getCapabilities, renderImage } from '@earendil-works/pi-tui'
import { SOURCE } from './whale.js'
import { WhaleImageFrames } from './whale-image.js'

const WHALE_IMAGE_ID_BASE = 5000

let sharedFrames = null

function frames() {
  if (sharedFrames === null) sharedFrames = new WhaleImageFrames().load()
  return sharedFrames
}

/** 当前终端是否可走图形协议（Kitty / iTerm2）。 */
export function whaleBitmapSupported() {
  return Boolean(getCapabilities().images)
}

/**
 * 为一帧生成可贴进正文区的终端行（Kitty：首行带序列 + 下方空行占位）。
 * @param {number} frameIndex
 * @param {number} bodyCols - 正文可用列数
 * @param {number} bodyRows - 正文可用行数
 * @returns {{ lines: string[], rows: number, columns: number } | null}
 */
export function buildWhaleBitmapPlacement(frameIndex, bodyCols, bodyRows) {
  if (!whaleBitmapSupported()) return null
  const atlas = frames()
  const maxWidth = Math.min(Math.max(16, Math.floor(bodyCols * 0.95)), 160)
  const maxHeight = Math.max(6, bodyRows)
  const result = renderImage(
    atlas.frame(frameIndex),
    { widthPx: atlas.width, heightPx: atlas.height },
    {
      imageId: WHALE_IMAGE_ID_BASE + (frameIndex % SOURCE.frames),
      maxWidthCells: maxWidth,
      maxHeightCells: maxHeight,
      moveCursor: false,
    },
  )
  if (result === null) return null
  const lines = [result.sequence]
  for (let i = 1; i < result.rows; i++) lines.push('')
  return { lines, rows: result.rows, columns: result.columns }
}