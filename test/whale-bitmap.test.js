import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { setCapabilities } from '@earendil-works/pi-tui'
import { buildWhaleBitmapPlacement, whaleBitmapSupported } from '../src/whale-bitmap.js'

describe('whale bitmap placement', () => {
  it('returns null when terminal has no image protocol', () => {
    setCapabilities({ images: false, trueColor: true, hyperlinks: false })
    assert.equal(whaleBitmapSupported(), false)
    assert.equal(buildWhaleBitmapPlacement(0, 80, 24), null)
  })

  it('emits kitty lines when images are supported', () => {
    setCapabilities({ images: 'kitty', trueColor: true, hyperlinks: false })
    const placement = buildWhaleBitmapPlacement(48, 100, 30)
    assert.ok(placement !== null)
    assert.ok(placement.rows >= 1)
    assert.ok(placement.lines[0].includes('\x1b_G'))
    assert.equal(placement.lines.length, placement.rows)
  })
})