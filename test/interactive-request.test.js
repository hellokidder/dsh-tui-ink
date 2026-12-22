import assert from 'node:assert/strict'
import { describe, it } from 'node:test'
import { handlesAgentInteractiveRequest } from '../src/session/interactive-request.js'

describe('handlesAgentInteractiveRequest', () => {
  const parentId = 'session-parent-1'
  const childId = 'session-child-9'

  it('rejects when agent is missing', () => {
    const app = { sessionId: parentId, owner: true, agent: {} }
    assert.equal(handlesAgentInteractiveRequest(app, {}), false)
  })

  it('accepts matching session id', () => {
    const app = { sessionId: parentId, owner: false, agent: null }
    const request = { agent: { session: { id: parentId } } }
    assert.equal(handlesAgentInteractiveRequest(app, request), true)
  })

  it('passthrough for mismatched id when not owner', () => {
    const app = { sessionId: parentId, owner: false, agent: null, observing: true }
    const request = { agent: { session: { id: childId } } }
    assert.equal(handlesAgentInteractiveRequest(app, request), false)
  })

  it('routes delegated subagent session when parent owns live agent', () => {
    const app = { sessionId: parentId, owner: true, agent: { session: { id: parentId } } }
    const request = { agent: { session: { id: childId } } }
    assert.equal(handlesAgentInteractiveRequest(app, request), true)
  })

  it('passthrough mismatched id when owner but no agent handle', () => {
    const app = { sessionId: parentId, owner: true, agent: null }
    const request = { agent: { session: { id: childId } } }
    assert.equal(handlesAgentInteractiveRequest(app, request), false)
  })
})