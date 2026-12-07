/**
 * 用 pi-tui 的图形协议层验证位图鲸鱼：
 *   PI_IMAGE_PROTOCOL=kitty node dev/whale-image-demo.mjs
 * 只打印编码结果（不依赖真实 kitten 终端），真终端里由 /orca 走同一路径。
 */
process.env.PI_IMAGE_PROTOCOL = process.env.PI_IMAGE_PROTOCOL ?? 'kitty'

import { renderImage, setCellDimensions, getCapabilities, deleteKittyImage } from '@earendil-works/pi-tui'
import { WhaleImageFrames } from '../src/whale-image.js'

setCellDimensions({ widthPx: 8, heightPx: 18 })
const frames = new WhaleImageFrames().load()
const caps = getCapabilities()
console.log(`capabilities: images=${caps.images} trueColor=${caps.trueColor}`)
console.log(`frames=${frames.count} source=${frames.width}×${frames.height}`)

for (const index of [24, 48, 96]) {
  const result = renderImage(frames.frame(index), { widthPx: frames.width, heightPx: frames.height }, {
    imageId: 4200 + index,
    maxWidthCells: 100,
    maxHeightCells: 40,
    moveCursor: false,
  })
  if (result === null) {
    console.log(`frame ${index}: null（终端不支持）`)
    continue
  }
  const head = JSON.stringify(result.sequence.slice(0, 28))
  const tail = JSON.stringify(result.sequence.slice(-12))
  console.log(
    `frame ${index}: ${result.columns}×${result.rows} cells, ${(result.sequence.length / 1024).toFixed(1)}KB, id=${result.imageId}`,
  )
  console.log(`   head=${head} … tail=${tail}`)
  console.log(`   a=T? ${result.sequence.includes('a=T')}  chunked? ${result.sequence.includes('m=1')}`)
}
console.log('cleanup:', JSON.stringify(deleteKittyImage(4224)))
