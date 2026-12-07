/**
 * 对比四种填充方式：同一帧、同一尺寸，只换字符集。
 *
 *   node dev/fills.mjs [帧号] [列] [行]
 */
import { readFileSync } from 'node:fs'
import { inflateSync } from 'node:zlib'
import { FILLS, SOURCE, renderLines } from '../src/whale.js'

const frame = Number(process.argv[2] ?? 48)
const cols = Number(process.argv[3] ?? 72)
const rows = Number(process.argv[4] ?? 20)
const raw = inflateSync(readFileSync(new URL('../assets/whale.bits.gz', import.meta.url)))
const FRAME_BYTES = (SOURCE.width / 8) * SOURCE.height
const bits = raw.subarray(frame * FRAME_BYTES, (frame + 1) * FRAME_BYTES)

for (const fill of FILLS) {
  console.log(`\n=== ${fill} @ ${cols}×${rows} ===`)
  console.log(renderLines(bits, cols, rows, fill).join('\n'))
}
