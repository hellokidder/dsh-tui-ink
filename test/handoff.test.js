import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, it } from 'node:test'
import {
  ackPath,
  readJson,
  removeFile,
  requestPath,
  sessionDir,
  writeJson,
} from '../src/handoff.js'

describe('handoff paths', () => {
  it('resolves session dir via glob pattern', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-handoff-'))
    try {
      const id = 'sess-abc'
      const dir = join(home, 'sessions', '2025-12-22', id)
      mkdirSync(dir, { recursive: true })
      writeFileSync(join(dir, '.keep'), '')
      assert.equal(sessionDir(home, id), dir)
      assert.equal(requestPath(home, id), join(dir, 'handoff.request.json'))
      assert.equal(ackPath(home, id), join(dir, 'handoff.ack.json'))
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })

  it('returns undefined when session is missing', () => {
    const home = mkdtempSync(join(tmpdir(), 'dsh-handoff-'))
    try {
      assert.equal(sessionDir(home, 'nope'), undefined)
      assert.equal(requestPath(home, 'nope'), undefined)
    } finally {
      rmSync(home, { recursive: true, force: true })
    }
  })
})

describe('readJson / writeJson / removeFile', () => {
  it('round-trips JSON and tolerates bad input', () => {
    const dir = mkdtempSync(join(tmpdir(), 'dsh-json-'))
    const path = join(dir, 'nested', 'data.json')
    try {
      assert.equal(readJson(path), undefined)
      writeJson(path, { from: 'ui', pid: 1, at: 0 })
      assert.deepEqual(readJson(path), { from: 'ui', pid: 1, at: 0 })
      assert.equal(readFileSync(path, 'utf8'), '{"from":"ui","pid":1,"at":0}')

      writeFileSync(path, '{not json')
      assert.equal(readJson(path), undefined)

      removeFile(path)
      assert.equal(readJson(path), undefined)
      removeFile(path) // idempotent
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('no-ops on undefined path', () => {
    assert.doesNotThrow(() => {
      readJson(undefined)
      writeJson(undefined, { a: 1 })
      removeFile(undefined)
    })
  })
})