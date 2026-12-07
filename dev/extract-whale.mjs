/**
 * 把首页鲸鱼的帧图集（breach-atlas.webp / .png）转成终端能直接画的 Braille 帧。
 *
 *   node dev/extract-whale.mjs            # 生成 assets/whale.frames.gz
 *   node dev/extract-whale.mjs --sample   # 顺便在终端预览几帧
 *
 * 图集编码（来自 @deepseek-ai/dsh-client-ui-brand-official 的 renderer.ts）：
 *   2304×1296，12 列 × 12 行放 137 帧，每帧 192×108 个格子；
 *   R 通道 = 圆点半径，G 通道 = 不透明度，B 通道无用。
 * 所以它本来就是一格一格的"点阵"，不是照片 —— 正好适合 Braille。
 *
 * Braille 一个字符是 2×4 个点，于是 192×108 → 96 列 × 27 行，
 * 宽高比和原图一致（96:54 ≈ 192:108）。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { inflateSync, deflateSync } from 'node:zlib'

const COLUMNS = 12
const CELL_W = 192
const CELL_H = 108
const FRAMES = 137
const ALPHA_FLOOR = 24 // G/255 ≈ 0.094：低于这个值的点视为噪点

// ── PNG 解码（只需 8bit RGB / RGBA，非隔行）─────────────────────────────

function decodePng(buffer) {
  if (buffer.readUInt32BE(0) !== 0x89504e47) throw new Error('not a png')
  let offset = 8
  let width = 0
  let height = 0
  let colorType = 0
  const idat = []
  while (offset < buffer.length) {
    const length = buffer.readUInt32BE(offset)
    const type = buffer.toString('ascii', offset + 4, offset + 8)
    const data = buffer.subarray(offset + 8, offset + 8 + length)
    if (type === 'IHDR') {
      width = data.readUInt32BE(0)
      height = data.readUInt32BE(4)
      const bitDepth = data[8]
      colorType = data[9]
      if (bitDepth !== 8) throw new Error(`unsupported bit depth ${bitDepth}`)
      if (data[12] !== 0) throw new Error('interlaced png is not supported')
    } else if (type === 'IDAT') {
      idat.push(data)
    } else if (type === 'IEND') {
      break
    }
    offset += 12 + length
  }
  const channels = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 0
  if (channels === 0) throw new Error(`unsupported color type ${colorType}`)
  const raw = inflateSync(Buffer.concat(idat))
  const stride = width * channels
  const pixels = Buffer.alloc(stride * height)
  let previous = Buffer.alloc(stride)
  for (let y = 0; y < height; y++) {
    const filter = raw[y * (stride + 1)]
    const line = raw.subarray(y * (stride + 1) + 1, y * (stride + 1) + 1 + stride)
    const current = Buffer.alloc(stride)
    for (let i = 0; i < stride; i++) {
      const left = i >= channels ? current[i - channels] : 0
      const up = previous[i]
      const upLeft = i >= channels ? previous[i - channels] : 0
      const value = line[i]
      let out
      switch (filter) {
        case 0:
          out = value
          break
        case 1:
          out = value + left
          break
        case 2:
          out = value + up
          break
        case 3:
          out = value + ((left + up) >> 1)
          break
        case 4: {
          const p = left + up - upLeft
          const pa = Math.abs(p - left)
          const pb = Math.abs(p - up)
          const pc = Math.abs(p - upLeft)
          out = value + (pa <= pb && pa <= pc ? left : pb <= pc ? up : upLeft)
          break
        }
        default:
          throw new Error(`unknown filter ${filter}`)
      }
      current[i] = out & 0xff
    }
    current.copy(pixels, y * stride)
    previous = current
  }
  return { width, height, channels, pixels }
}

// ── 帧 → Braille ────────────────────────────────────────────────────────

const BRAILLE_BITS = [
  [0x01, 0x08],
  [0x02, 0x10],
  [0x04, 0x20],
  [0x40, 0x80],
]

function frameToBraille(png, index, alphaFloor) {
  const { pixels, channels, width } = png
  const offsetX = (index % COLUMNS) * CELL_W
  const offsetY = Math.floor(index / COLUMNS) * CELL_H
  const rows = []
  for (let row = 0; row < CELL_H / 4; row++) {
    let line = ''
    for (let col = 0; col < CELL_W / 2; col++) {
      let bits = 0
      for (let dy = 0; dy < 4; dy++) {
        for (let dx = 0; dx < 2; dx++) {
          const x = offsetX + col * 2 + dx
          const y = offsetY + row * 4 + dy
          const offset = (y * width + x) * channels
          const alpha = pixels[offset + 1] // G 通道 = 不透明度
          if (alpha >= alphaFloor) bits |= BRAILLE_BITS[dy][dx]
        }
      }
      line += bits === 0 ? ' ' : String.fromCodePoint(0x2800 + bits)
    }
    rows.push(line)
  }
  return rows
}

// ── 主流程 ──────────────────────────────────────────────────────────────

const pngPath = new URL('../assets/atlas.png', import.meta.url)
const png = decodePng(readFileSync(pngPath))
if (png.width !== CELL_W * COLUMNS || png.height !== CELL_H * Math.ceil(FRAMES / COLUMNS)) {
  throw new Error(`atlas geometry mismatch: ${png.width}×${png.height}`)
}

const frames = []
for (let i = 0; i < FRAMES; i++) frames.push(frameToBraille(png, i, ALPHA_FLOOR))

const json = JSON.stringify({ width: CELL_W / 2, height: CELL_H / 4, fps: 24, frames })
const gz = deflateSync(Buffer.from(json, 'utf8'), { level: 9 })
const outPath = new URL('../assets/whale.frames.gz', import.meta.url)
writeFileSync(outPath, gz)
console.log(`frames=${FRAMES} grid=${CELL_W / 2}×${CELL_H / 4} json=${(json.length / 1024).toFixed(0)}KB gz=${(gz.length / 1024).toFixed(1)}KB`)

if (process.argv.includes('--sample')) {
  for (const index of [24, 48, 72, 96]) {
    console.log(`\n--- frame ${index} ---`)
    console.log(frames[index].join('\n'))
  }
}
