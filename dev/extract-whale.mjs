/**
 * 把首页鲸鱼的帧图集（breach-atlas.webp / .png）转成终端能用的位图。
 *
 *   node dev/extract-whale.mjs            # 生成 assets/whale.bits.gz
 *   node dev/extract-whale.mjs --sample   # 顺便在终端预览几帧
 *
 * 图集编码（来自 @deepseek-ai/dsh-client-ui-brand-official 的 renderer.ts）：
 *   2304×1296，12 列 × 12 行放 137 帧，每帧 192×108 个格子；
 *   R 通道 = 圆点半径，G 通道 = 不透明度，B 通道无用。
 * 所以它本来就是一格一格的"点阵"，不是照片 —— 正好适合 Braille。
 *
 * 产物是**源分辨率**的 1bit 位图（137 × 192×108），运行时再按终端宽度
 * 做盒式采样，所以窄终端是等比缩小而不是裁切。
 */
import { readFileSync, writeFileSync } from 'node:fs'
import { inflateSync, deflateSync } from 'node:zlib'
import { SOURCE, brailleLines } from '../src/whale.js'

const COLUMNS = 12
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

// ── 帧 → 打包位图 ───────────────────────────────────────────────────────

const png = decodePng(readFileSync(new URL('../assets/atlas.png', import.meta.url)))
const expectedWidth = SOURCE.width * COLUMNS
const expectedHeight = SOURCE.height * Math.ceil(SOURCE.frames / COLUMNS)
if (png.width !== expectedWidth || png.height !== expectedHeight) {
  throw new Error(`atlas geometry mismatch: ${png.width}×${png.height}`)
}

const ROW_BYTES = SOURCE.width / 8
const FRAME_BYTES = ROW_BYTES * SOURCE.height
const out = Buffer.alloc(SOURCE.frames * FRAME_BYTES)
for (let frame = 0; frame < SOURCE.frames; frame++) {
  const originX = (frame % COLUMNS) * SOURCE.width
  const originY = Math.floor(frame / COLUMNS) * SOURCE.height
  const base = frame * FRAME_BYTES
  for (let y = 0; y < SOURCE.height; y++) {
    for (let x = 0; x < SOURCE.width; x++) {
      const offset = ((originY + y) * png.width + originX + x) * png.channels
      if (png.pixels[offset + 1] >= ALPHA_FLOOR) {
        out[base + y * ROW_BYTES + (x >> 3)] |= 0x80 >> (x & 7)
      }
    }
  }
}

const gz = deflateSync(out, { level: 9 })
writeFileSync(new URL('../assets/whale.bits.gz', import.meta.url), gz)
console.log(
  `frames=${SOURCE.frames} source=${SOURCE.width}×${SOURCE.height} ` +
    `raw=${(out.length / 1024).toFixed(0)}KB gz=${(gz.length / 1024).toFixed(1)}KB`,
)

if (process.argv.includes('--sample')) {
  const frame = (index, cols, rows) => {
    const slice = out.subarray(index * FRAME_BYTES, (index + 1) * FRAME_BYTES)
    console.log(`\n--- frame ${index} @ ${cols}×${rows} ---`)
    console.log(brailleLines(slice, cols, rows).join('\n'))
  }
  frame(48, 96, 27)
  frame(48, 64, 18)
  frame(48, 40, 11)
}
