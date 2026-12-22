/**
 * Whether this TUI instance should show approval / user-question modals for a request.
 *
 * - Same session id as the active transcript → handle locally.
 * - Parent session with ownership + live agent handle → also handle delegated (subagent)
 *   session ids so tool approvals are not passed through to `next()` (which fails).
 * - Read-only watch or unrelated sessions → passthrough via `next()`.
 */
export function handlesAgentInteractiveRequest(app, request) {
  if (request?.agent === undefined) return false
  const sid = String(request.agent.session?.id ?? '')
  if (sid === '' || app.sessionId === null) return false
  if (sid === String(app.sessionId)) return true
  return app.owner === true && app.agent !== null
}