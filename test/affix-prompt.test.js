import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MIN_TRANSCRIPT_ROWS,
  anchorAffixActive,
  deriveAffixTarget,
} from '../src/affix-prompt.js'

describe('anchorAffixActive', () => {
  it('returns 0 when scroll is above first message', () => {
    const spans = [{ start: 5, end: 10 }, { start: 12, end: 18 }]
    assert.equal(anchorAffixActive(0, spans), 0)
    assert.equal(anchorAffixActive(4, spans), 0)
  })

  it('picks the last message whose start is at or above scroll', () => {
    const spans = [{ start: 0, end: 4 }, { start: 5, end: 9 }, { start: 10, end: 20 }]
    assert.equal(anchorAffixActive(0, spans), 1)
    assert.equal(anchorAffixActive(5, spans), 2)
    assert.equal(anchorAffixActive(10, spans), 3)
    assert.equal(anchorAffixActive(99, spans), 3)
  })

  it('returns 0 for empty spans', () => {
    assert.equal(anchorAffixActive(0, []), 0)
  })
})

describe('deriveAffixTarget', () => {
  const spans = [
    { start: 0, end: 6 },
    { start: 8, end: 14 },
  ]

  it('activates first message when scroll reaches its start', () => {
    const r = deriveAffixTarget(0, 20, 0, spans, 0, 0, 0)
    assert.deepEqual(r, { active: 1, height: 0 })
    const r2 = deriveAffixTarget(2, 20, 0, spans, 0, 0, 0)
    assert.equal(r2.active, 1)
    assert.equal(r2.height, 2)
  })

  it('hands off to next message when scroll reaches next.start', () => {
    const r = deriveAffixTarget(8, 20, 0, spans, 1, 0, 0)
    assert.equal(r.active, 2)
    assert.equal(r.height, 0)
  })

  it('steps back when scrolling above active message start', () => {
    const r = deriveAffixTarget(7, 20, 0, spans, 2, 0, 0)
    assert.equal(r.active, 1)
  })

  it('caps pin height by maxRows in summary mode', () => {
    const tall = [{ start: 0, end: 30 }]
    const r = deriveAffixTarget(20, 10, 0, tall, 1, 0, 5)
    assert.equal(r.height, 7) // maxRows + 2
  })

  it('respects MIN_TRANSCRIPT_ROWS monster-prompt cap', () => {
    const tall = [{ start: 0, end: 50 }]
    const viewport = 10
    const rendered = 8
    const totalSpace = viewport + rendered
    const r = deriveAffixTarget(40, viewport, rendered, tall, 1, 0, 0)
    assert.equal(r.height, totalSpace - MIN_TRANSCRIPT_ROWS)
  })

  it('returns inactive when no spans', () => {
    assert.deepEqual(deriveAffixTarget(5, 10, 0, [], 2, 0, 0), { active: 0, height: 0 })
  })
})