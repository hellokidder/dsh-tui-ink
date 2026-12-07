/**
 * 把图集里的 137 帧光栅化成真正的位图（PNG），供 Kitty/iTerm2 图形协议显示。
 *
 *   node dev/rasterize-whale.mjs
 *
 * 图集编码：R = 圆点半径，G = 不透明度，B 无用。这里按 App 的做法画圆点，
 * 用 4 倍分辨率 + 边缘 1px 的解析式覆盖，得到抗锯齿效果。
 * 产物：assets/whale.frames.png.gz（JSON：{width,height,frames:[base64...]}）
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { deflateSync } from 'node:zlib'
import { decodePng, encodePng } from './png.mjs'

const SCALE = 4 // 192×108 → 768×432
const SOURCE = { width: 192, height: 108, frames: 137, columns: 12, durationMs: 5700 }
const ALPHA_FLOOR = 6
// 中灰在深色和浅色主题上都看得见（白鲸在浅色背景上会消失）
const INK = 150
const BOOST = 0.8
/** 和网页端一致的整段淡入淡出包络。 */
const fadeAt = (progress) => Math.min(1, progress * 15, (1 - progress) * 10)

const atlas = decodePng(readFileSync(new URL('../assets/atlas.png', import.meta.url)))
if (atlas.width !== SOURCE.width * SOURCE.columns) throw new Error('unexpected atlas width')

const width = SOURCE.width * SCALE
const height = SOURCE.height * SCALE
const frames = []

for (let frame = 0; frame < SOURCE.frames; frame++) {
  const originX = (frame % SOURCE.columns) * SOURCE.width
  const originY = Math.floor(frame / SOURCE.columns) * SOURCE.height
  const fade = fadeAt(frame / (SOURCE.frames - 1))
  const alpha = new Float32Array(width * height)

  for (let cy = 0; cy < SOURCE.height; cy++) {
    for (let cx = 0; cx < SOURCE.width; cx++) {
      const offset = ((originY + cy) * atlas.width + originX + cx) * atlas.channels
      const radius = (atlas.pixels[offset] / 255) * SCALE
      const opacity = atlas.pixels[offset + 1] / 255
      if (opacity * 255 < ALPHA_FLOOR || radius <= 0) continue
      const centerX = (cx + 0.5) * SCALE
      const centerY = (cy + 0.5) * SCALE
      const x0 = Math.max(0, Math.floor(cx * SCALE))
      const x1 = Math.min(width, Math.ceil((cx + 1) * SCALE))
      const y0 = Math.max(0, Math.floor(cy * SCALE))
      const y1 = Math.min(height, Math.ceil((cy + 1) * SCALE))
      for (let y = y0; y < y1; y++) {
        const dy = y + 0.5 - centerY
        for (let x = x0; x < x1; x++) {
          const dx = x + 0.5 - centerX
          const distance = Math.sqrt(dx * dx + dy * dy)
          const cover = Math.min(1, Math.max(0, radius - distance + 0.5))
          if (cover <= 0) continue
          const index = y * width + x
          const value = opacity * cover * fade * BOOST
          if (value > alpha[index]) alpha[index] = value
        }
      }
    }
  }

  const rgba = Buffer.alloc(width * height * 4)
  for (let i = 0; i < alpha.length; i++) {
    const a = alpha[i]
    if (a <= 0) continue
    rgba[i * 4] = INK
    rgba[i * 4 + 1] = INK
    rgba[i * 4 + 2] = INK
    rgba[i * 4 + 3] = Math.round(a * 255)
  }
  const png = encodePng(width, height, rgba)
  frames.push(png.toString('base64'))
  if (frame === 48) {
    writeFileSync(new URL('../assets/whale-frame48.png', import.meta.url), png)
    writeFileSync(new URL('../dev/whale-preview.png', import.meta.url), compositePreview(rgba))
  }
}

const json = JSON.stringify({ width, height, frames })
const gz = deflateSync(Buffer.from(json, 'utf8'), { level: 9 })
writeFileSync(new URL('../assets/whale.frames.png.gz', import.meta.url), gz)
console.log(
  `frames=${frames.length} size=${width}×${height} json=${(json.length / 1024 / 1024).toFixed(2)}MB gz=${(gz.length / 1024).toFixed(0)}KB`,
)

/** 把一帧同时叠在深色和浅色背景上，方便肉眼检查可见度。 */
function compositePreview(rgba) {
  const out = Buffer.alloc(width * 2 * height * 4)
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) {
      const index = (y * width + x) * 4
      const a = rgba[index + 3] / 255
      for (let side = 0; side < 2; side++) {
        const base = side === 0 ? 30 : 245
        const target = ((y * width * 2 + x + side * width)) * 4
        out[target] = Math.round(rgba[index] * a + base * (1 - a))
        out[target + 1] = Math.round(rgba[index + 1] * a + base * (1 - a))
        out[target + 2] = Math.round(rgba[index + 2] * a + base * (1 - a))
        out[target + 3] = 255
      }
    }
  }
  return encodePng(width * 2, height, out)
}
