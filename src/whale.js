/**
 * 首页鲸鱼：把 dsh 的 breach-atlas 点阵帧图在终端里按 Braille 播放。
 *
 * 素材由 dev/extract-whale.mjs 从 @deepseek-ai/dsh-client-ui-brand-official 的
 * assets/breach-atlas.webp 转出（R=半径 G=不透明度，192×108 格 × 137 帧），
 * 这里只负责按时间轴取帧 —— 和网页端 renderer.ts 的 progress/frame 算法一致。
 */
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'

const ATLAS = new URL('../assets/whale.frames.gz', import.meta.url)

export class WhalePlayer {
  constructor() {
    this.frames = null
    this.width = 0
    this.height = 0
    this.fps = 24
    this.durationMs = 0
    this.startedAt = 0
    this.playing = false
  }

  /** 首次播放时才解压图集（37KB gz → 358KB JSON，一次几毫秒）。 */
  load() {
    if (this.frames !== null) return this
    const atlas = JSON.parse(inflateSync(readFileSync(ATLAS)).toString('utf8'))
    this.frames = atlas.frames
    this.width = atlas.width
    this.height = atlas.height
    this.fps = atlas.fps
    this.durationMs = (this.frames.length / this.fps) * 1000
    return this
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

  /** 当前帧的 27 行 Braille；不在播放时返回 null。 */
  current() {
    if (!this.active) return null
    const elapsed = (performance.now() - this.startedAt) / 1000
    const index = Math.min(this.frames.length - 1, Math.floor(elapsed * this.fps))
    return this.frames[index]
  }
}
