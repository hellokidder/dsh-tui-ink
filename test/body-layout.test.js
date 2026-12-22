import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import {
  MARKDOWN_THROTTLE_MS,
  buildBodyLayout,
  layoutKeyForEntry,
  renderedMarkdownThrottled,
} from '../src/render/body-layout.js'

describe('layoutKeyForEntry', () => {
  it('changes when user text or cols change', () => {
    const entry = { kind: 'user', text: 'hi' }
    const a = layoutKeyForEntry(entry, 80, 0)
    const b = layoutKeyForEntry({ ...entry, text: 'bye' }, 80, 0)
    const c = layoutKeyForEntry(entry, 60, 0)
    assert.notEqual(a, b)
    assert.notEqual(a, c)
  })

  it('includes spinner frame for running tools', () => {
    const entry = { kind: 'tool', toolStatus: 'running', text: 'bash ls', toolName: 'bash', toolArgs: 'ls' }
    assert.notEqual(layoutKeyForEntry(entry, 80, 0), layoutKeyForEntry(entry, 80, 1))
    const done = { ...entry, kind: 'tool-done', toolStatus: 'done' }
    assert.equal(layoutKeyForEntry(done, 80, 0), layoutKeyForEntry(done, 80, 99))
  })
})

describe('renderedMarkdownThrottled', () => {
  it('reuses lines within throttle window while text grows', () => {
    const entry = { text: '# Hello', markdown: true }
    const width = 40
    const t0 = 1_000_000
    const first = renderedMarkdownThrottled(entry, width, t0)
    entry.text = '# Hello world'
    const second = renderedMarkdownThrottled(entry, width, t0 + MARKDOWN_THROTTLE_MS - 1)
    assert.deepEqual(second, first)
    const third = renderedMarkdownThrottled(entry, width, t0 + MARKDOWN_THROTTLE_MS)
    assert.notDeepEqual(third, first)
  })
})

describe('buildBodyLayout', () => {
  it('concatenates cached slices and only relayouts changed entries', () => {
    const entries = [
      { kind: 'user', text: 'one' },
      { kind: 'assistant', text: 'two', markdown: true },
    ]
    const cache = new WeakMap()
    const hooks = {
      spinnerFrame: 0,
      toolRow: () => '',
      turnProcessLines: () => ({ lines: [], click: null }),
    }
    const layout1 = buildBodyLayout(entries, 76, hooks, cache)
    assert.ok(layout1.lines.length > 2)

    entries[0].text = 'one edited'
    const layout2 = buildBodyLayout(entries, 76, hooks, cache)
    assert.notEqual(layout1.lines.join('\n'), layout2.lines.join('\n'))

    const layout3 = buildBodyLayout(entries, 76, hooks, cache)
    assert.equal(layout3.lines.join('\n'), layout2.lines.join('\n'))
  })
})