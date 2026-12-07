/**
 * 鲸鱼的位图帧（Kitty / iTerm2 图形协议用）。
 *
 * 由 dev/rasterize-whale.mjs 生成：137 帧、768×432、中灰 + alpha，
 * 淡入淡出已经烘进 alpha 里，播放时不再需要额外处理透明度。
 */
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

const ATLAS = new URL('../assets/whale.frames.png.gz', import.meta.url)

export class WhaleImageFrames {
  constructor() {
    this.data = null
  }

  /** 首次使用时才解压（1.1MB gz → 1.7MB JSON）。 */
  load() {
    if (this.data !== null) return this
    const parsed = JSON.parse(inflateSync(readFileSync(ATLAS)).toString('utf8'))
    if (!Array.isArray(parsed.frames) || parsed.frames.length === 0) {
      throw new Error('whale image atlas is empty')
    }
    this.data = parsed
    return this
  }

  get width() {
    return this.load().data.width
  }

  get height() {
    return this.load().data.height
  }

  get count() {
    return this.load().data.frames.length
  }

  /** 取第 index 帧的 base64 PNG（越界钳到首尾）。 */
  frame(index) {
    const frames = this.load().data.frames
    return frames[Math.max(0, Math.min(frames.length - 1, index))]
  }
}
