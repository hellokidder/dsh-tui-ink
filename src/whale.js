/**
 * 首页鲸鱼：把 dsh 的 breach-atlas 点阵帧图在终端里按 Braille 播放。
 *
 * 素材由 dev/extract-whale.mjs 从 @deepseek-ai/dsh-client-ui-brand-official 的
 * assets/breach-atlas.webp 转出（R=半径 G=不透明度，192×108 格 × 137 帧）。
 * 这里存的是**源分辨率的位图**，所以可以按终端宽度现算尺寸：
 * 一个 Braille 字符是 2×4 个点，目标字符数 × (2, 4) 就是目标点阵，
 * 再从 192×108 做盒式采样 —— 窄终端不是裁切，是等比缩小。
 */
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

const ATLAS = new URL('../assets/whale.bits.gz', import.meta.url)

/** 源图集几何：每帧 192×108 个格，1 bit/格，按行打包。 */
export const SOURCE = { width: 192, height: 108, frames: 137, fps: 24 }
const ROW_BYTES = SOURCE.width / 8
const FRAME_BYTES = ROW_BYTES * SOURCE.height

// Braille 点位：dy 行、dx 列 → 码位偏移
const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
]

const THRESHOLD = 0.32

/**
 * 把一帧位图采样成 Braille 行。
 * @param bits - 源帧的打包位图（192×108）。
 * @param cols - 目标字符列数（每列 2 个点）。
 * @param rows - 目标字符行数（每行 4 个点）。
 * @returns rows 行、每行 cols 个字符。
 */
/** 逐点的覆盖率：缩小时盒式平均，放大时双线性插值。 */
function coverageGrid(bits, dotW, dotH) {
  const coverage = new Float32Array(dotW * dotH)
  if (dotW > SOURCE.width || dotH > SOURCE.height) {
    for (let ty = 0; ty < dotH; ty++) {
      const fy = ((ty + 0.5) * SOURCE.height) / dotH - 0.5
      const y0 = Math.max(0, Math.min(SOURCE.height - 1, Math.floor(fy)))
      const y1 = Math.min(SOURCE.height - 1, y0 + 1)
      const dy = Math.max(0, Math.min(1, fy - Math.floor(fy)))
      for (let tx = 0; tx < dotW; tx++) {
        const fx = ((tx + 0.5) * SOURCE.width) / dotW - 0.5
        const x0 = Math.max(0, Math.min(SOURCE.width - 1, Math.floor(fx)))
        const x1 = Math.min(SOURCE.width - 1, x0 + 1)
        const dx = Math.max(0, Math.min(1, fx - Math.floor(fx)))
        const top = bitAt(bits, x0, y0) * (1 - dx) + bitAt(bits, x1, y0) * dx
        const bottom = bitAt(bits, x0, y1) * (1 - dx) + bitAt(bits, x1, y1) * dx
        coverage[ty * dotW + tx] = top * (1 - dy) + bottom * dy
      }
    }
    return coverage
  }
  const xFrom = new Int32Array(dotW)
  const xTo = new Int32Array(dotW)
  const yFrom = new Int32Array(dotH)
  const yTo = new Int32Array(dotH)
  for (let i = 0; i < dotW; i++) {
    xFrom[i] = Math.floor((i * SOURCE.width) / dotW)
    xTo[i] = Math.max(xFrom[i] + 1, Math.ceil(((i + 1) * SOURCE.width) / dotW))
  }
  for (let i = 0; i < dotH; i++) {
    yFrom[i] = Math.floor((i * SOURCE.height) / dotH)
    yTo[i] = Math.max(yFrom[i] + 1, Math.ceil(((i + 1) * SOURCE.height) / dotH))
  }
  for (let ty = 0; ty < dotH; ty++) {
    for (let tx = 0; tx < dotW; tx++) {
      let on = 0
      let total = 0
      for (let y = yFrom[ty]; y < yTo[ty]; y++) {
        const rowOffset = y * ROW_BYTES
        for (let x = xFrom[tx]; x < xTo[tx]; x++) {
          total++
          if (bits[rowOffset + (x >> 3)] & (0x80 >> (x & 7))) on++
        }
      }
      coverage[ty * dotW + tx] = total === 0 ? 0 : on / total
    }
  }
  return coverage
}

/** 四象限块：2×2 子格 → 一个字符。 */
const QUAD = {
  1: '▘', 2: '▝', 4: '▖', 8: '▗',
  3: '▀', 12: '▄', 5: '▌', 10: '▐',
  13: '▙', 7: '▛', 14: '▜', 11: '▟',
  6: '▚', 9: '▞', 15: '█',
}

/** 字符画密度梯度（从空到实）。 */
const ASCII = [' ', '·', ':', '-', '=', '+', '*', '#', '%', '@']

/** 可选的填充方式。 */
export const FILLS = ['braille', 'quad', 'half', 'ascii']

/**
 * 把一帧位图渲染成字符行。
 * @param bits - 源帧的打包位图（192×108）。
 * @param cols - 目标字符列数。
 * @param rows - 目标字符行数。
 * @param fill - 填充方式：braille（2×4 点）、quad（2×2 象限块）、half（上下半块）、ascii（密度梯度）。
 * @returns rows 行、每行 cols 个字符。
 */
export function renderLines(bits, cols, rows, fill = 'braille') {
  if (fill === 'quad') {
    const dotW = cols * 2
    const dotH = rows * 2
    const coverage = coverageGrid(bits, dotW, dotH)
    const lines = []
    for (let row = 0; row < rows; row++) {
      let line = ''
      for (let col = 0; col < cols; col++) {
        let value = 0
        if (coverage[(row * 2) * dotW + col * 2] >= 0.35) value |= 1
        if (coverage[(row * 2) * dotW + col * 2 + 1] >= 0.35) value |= 2
        if (coverage[(row * 2 + 1) * dotW + col * 2] >= 0.35) value |= 4
        if (coverage[(row * 2 + 1) * dotW + col * 2 + 1] >= 0.35) value |= 8
        line += QUAD[value] ?? ' '
      }
      lines.push(line)
    }
    return lines
  }

  if (fill === 'half') {
    const dotW = cols
    const dotH = rows * 2
    const coverage = coverageGrid(bits, dotW, dotH)
    const lines = []
    for (let row = 0; row < rows; row++) {
      let line = ''
      for (let col = 0; col < cols; col++) {
        const top = coverage[(row * 2) * dotW + col] >= 0.4
        const bottom = coverage[(row * 2 + 1) * dotW + col] >= 0.4
        line += top && bottom ? '█' : top ? '▀' : bottom ? '▄' : ' '
      }
      lines.push(line)
    }
    return lines
  }

  if (fill === 'ascii') {
    const coverage = coverageGrid(bits, cols, rows)
    const lines = []
    for (let row = 0; row < rows; row++) {
      let line = ''
      for (let col = 0; col < cols; col++) {
        const value = coverage[row * cols + col]
        const index = Math.min(ASCII.length - 1, Math.floor(Math.sqrt(value) * ASCII.length))
        line += ASCII[index]
      }
      lines.push(line)
    }
    return lines
  }

  // braille：2×4 个点一个字符，细节最多
  const dotW = cols * 2
  const dotH = rows * 4
  const coverage = coverageGrid(bits, dotW, dotH)
  const lines = []
  for (let row = 0; row < rows; row++) {
    let line = ''
    for (let col = 0; col < cols; col++) {
      let value = 0
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const x = col * 2 + dx
          const y = row * 4 + dy
          if (coverage[y * dotW + x] >= THRESHOLD) value |= BRAILLE_BITS[dy][dx]
        }
      }
      line += value === 0 ? ' ' : String.fromCodePoint(0x2800 + value)
    }
    lines.push(line)
  }
  return lines
}

/** 兼容旧调用点：默认 Braille。 */
export function brailleLines(bits, cols, rows) {
  return renderLines(bits, cols, rows, 'braille')
}

/** 读源位图的一个点（越界钳到边缘）。 */
function bitAt(bits, x, y) {
  return bits[y * ROW_BYTES + (x >> 3)] & (0x80 >> (x & 7)) ? 1 : 0
}

export class WhalePlayer {
  constructor() {
    this.atlas = null
    this.startedAt = 0
    this.playing = false
    this.cache = { index: -1, cols: 0, rows: 0, lines: [] }
  }

  load() {
    if (this.atlas !== null) return this
    const raw = inflateSync(readFileSync(ATLAS))
    if (raw.length !== SOURCE.frames * FRAME_BYTES) {
      throw new Error(`whale atlas size mismatch: ${raw.length} bytes`)
    }
    this.atlas = raw
    return this
  }

  get durationMs() {
    return (SOURCE.frames / SOURCE.fps) * 1000
  }

  play() {
    this.load()
    this.startedAt = performance.now()
    this.playing = true
    return this
  }

  get active() {
    return this.playing && performance.now() - this.startedAt < this.durationMs
  }

  /** 立刻结束播放（Esc 或命令打断时用）。 */
  stop() {
    this.playing = false
  }

  /** 当前帧序号；不在播放时返回 -1。 */
  index() {
    if (!this.active) return -1
    const elapsed = (performance.now() - this.startedAt) / 1000
    return Math.min(SOURCE.frames - 1, Math.floor(elapsed * SOURCE.fps))
  }

  /**
   * 当前帧在给定字符尺寸下的 Braille 行；不在播放返回 null。
   * @param cols - 终端可用列数。
   * @param rows - 终端可用行数。
   */
  lines(cols, rows, fill = 'braille') {
    const index = this.index()
    if (index < 0) return null
    const cache = this.cache
    if (cache.index === index && cache.cols === cols && cache.rows === rows && cache.fill === fill) {
      return cache.lines
    }
    const frame = this.atlas.subarray(index * FRAME_BYTES, (index + 1) * FRAME_BYTES)
    const lines = renderLines(frame, cols, rows, fill)
    this.cache = { index, cols, rows, fill, lines }
    return lines
  }
}

/**
 * 一个字符格子的物理高宽比（height / width）。
 * 实测值 = 行高 / 字形前进宽度，两者都以 em 计：常见 monospace 前进宽 0.5–0.6em、
 * 行高 1.2–1.5em，所以结果是 2.0–3.0，取决于字体和终端的行距设置。
 * 这里取本机校准值 2.6（/aspect 可随时重校，DSH_TUI_INK_CELL_ASPECT 可覆盖）。
 */
export const DEFAULT_CELL_ASPECT = 2.6

/** 字符列数上限：再大也只是把点阵块放大，没有更多细节。 */
export const MAX_COLS = 160

/**
 * 给定可用格子，算出保持 16:9 的鲸鱼字符尺寸（最多 96×27，即源分辨率 1:1）。
 * @param cols - 可用列数。
 * @param rows - 可用行数。
 * @param aspect - 字符格高宽比；行数 = 列数 / (16:9) / aspect。
 */
export function fitWhale(cols, rows, aspect = DEFAULT_CELL_ASPECT) {
  // 不再限制在 1:1（96 列）：宽终端里让它铺满，最多放大到 160 列
  const maxCols = Math.min(MAX_COLS, Math.max(0, Math.floor(cols * 0.95)))
  if (maxCols < 16 || rows < 6) return null
  const ratio = SOURCE.width / SOURCE.height // 16:9
  let width = Math.floor(maxCols)
  let height = Math.round(width / ratio / aspect)
  if (height > rows) {
    height = Math.floor(rows)
    width = Math.min(width, Math.floor(height * ratio * aspect))
  }
  if (width < 16 || height < 6) return null
  return { cols: width, rows: height }
}
