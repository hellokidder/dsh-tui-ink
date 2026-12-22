import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { isHandoffAck, isHandoffRequest } from '../src/handoff.js'

describe('handoff JSON contract', () => {
  it('accepts TUI → peer requests', () => {
    assert.equal(isHandoffRequest({ from: 'ui', pid: process.pid, at: Date.now() }), true)
    assert.equal(isHandoffRequest({ from: 'app', pid: 42, at: 0 }), true)
  })

  it('rejects malformed requests', () => {
    assert.equal(isHandoffRequest(null), false)
    assert.equal(isHandoffRequest({ from: 'peer', pid: 1, at: 0 }), false)
    assert.equal(isHandoffRequest({ from: 'ui', pid: 0, at: 0 }), false)
    assert.equal(isHandoffRequest({ from: 'ui', pid: 1.5, at: 0 }), false)
    assert.equal(isHandoffRequest({ from: 'ui', pid: 1 }), false)
  })

  it('accepts ack payloads from both directions', () => {
    assert.equal(isHandoffAck({ by: 'peer', status: 'released', at: 1 }), true)
    assert.equal(isHandoffAck({ by: 'tui', status: 'waiting', at: 2 }), true)
    assert.equal(isHandoffAck({ by: 'ui', status: 'needs-ui', at: 3 }), true)
  })

  it('rejects malformed acks', () => {
    assert.equal(isHandoffAck({ by: 'peer', status: 'done', at: 1 }), false)
    assert.equal(isHandoffAck({ by: 'kernel', status: 'released', at: 1 }), false)
    assert.equal(isHandoffAck(undefined), false)
  })
})