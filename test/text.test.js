import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  charWidth,
  sliceCells,
  tailText,
  textWidth,
  truncateAnsi,
  truncateText,
  visibleWidth,
  wrapText,
} from '../src/text.js'

describe('charWidth', () => {
  it('treats ASCII as width 1', () => {
    assert.equal(charWidth('a'.codePointAt(0)), 1)
    assert.equal(charWidth(' '.codePointAt(0)), 1)
  })

  it('treats CJK as width 2', () => {
    assert.equal(charWidth('中'.codePointAt(0)), 2)
    assert.equal(charWidth('語'.codePointAt(0)), 2)
  })

  it('treats common emoji as width 2', () => {
    assert.equal(charWidth('🎉'.codePointAt(0)), 2)
  })

  it('ignores control characters', () => {
    assert.equal(charWidth(0), 0)
    assert.equal(charWidth(31), 0)
  })
})

describe('wrapText', () => {
  it('preserves empty lines', () => {
    assert.deepEqual(wrapText('a\n\nb', 80), ['a', '', 'b'])
  })

  it('breaks on spaces before hard-cutting English', () => {
    const lines = wrapText('hello world foo', 8)
    assert.deepEqual(lines, ['hello', 'world', 'foo'])
  })

  it('hard-cuts CJK without spaces', () => {
    const lines = wrapText('中文测试宽度', 4)
    assert.ok(lines.length >= 2)
    for (const line of lines) {
      assert.ok(textWidth(line) <= 4)
    }
  })
})

describe('truncateAnsi', () => {
  it('counts visible width only and keeps ANSI sequences in output', () => {
    const raw = '\x1b[31mred\x1b[0m tail'
    const out = truncateAnsi(raw, 3)
    assert.equal(visibleWidth(out), 3)
    assert.match(out, /^\x1b\[31m/)
  })

  it('does not split wide characters mid-cell', () => {
    const out = truncateAnsi('a中b', 3)
    assert.equal(out, 'a中')
  })
})

describe('truncateText', () => {
  it('adds ellipsis when over limit', () => {
    assert.equal(truncateText('abcdef', 4), 'abc…')
  })

  it('returns unchanged when within limit', () => {
    const s = 'short'
    assert.equal(truncateText(s, 10), s)
  })
})

describe('tailText', () => {
  it('shows tail with ellipsis prefix', () => {
    const out = tailText('0123456789', 5)
    assert.ok(out.startsWith('…'))
    assert.ok(textWidth(out) <= 5)
  })
})

describe('visibleWidth / sliceCells', () => {
  it('ignores ANSI in visibleWidth', () => {
    assert.equal(visibleWidth('\x1b[1mbold\x1b[0m'), 4)
  })

  it('sliceCells respects cell boundaries', () => {
    assert.equal(sliceCells('ab中文', 0, 3), 'ab')
    assert.equal(sliceCells('ab中文', 2, 2), '中')
  })
})