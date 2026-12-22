/**
 * 会话交接（handoff）的文件协议：放在会话目录里的两个小 JSON。
 *
 *   handoff.request.json      请求方写（TUI → App peer）：{ from: 'ui', pid, at }
 *   handoff.ack.json          持有方写：{ by: 'ui'|'peer', status: 'released'|'needs-ui'|'waiting', at }
 *   handoff.app-request.json  App 端输入触发（App peer → TUI）：{ from: 'app', pid, at }
 *   handoff.app-ack.json      TUI 写：{ by: 'tui', status: 'waiting'|'released'|'needs-ui', at }
 *
 * 所有权仍然由内核 flock（session.lock）裁决，这两个文件只负责"告知/协商"，
 * 所以坏掉的请求文件永远不会让会话无法打开（读句柄不需要锁）。
 */
import { existsSync, globSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'

export function sessionDir(home, id) {
  try {
    return globSync(join(home, 'sessions', '*', id))[0]
  } catch {
    return undefined
  }
}

export function requestPath(home, id) {
  const dir = sessionDir(home, id)
  return dir === undefined ? undefined : join(dir, 'handoff.request.json')
}

export function ackPath(home, id) {
  const dir = sessionDir(home, id)
  return dir === undefined ? undefined : join(dir, 'handoff.ack.json')
}

/** 反向交接：App 端用户输入时写给 TUI 的让出请求。 */
export function appRequestPath(home, id) {
  const dir = sessionDir(home, id)
  return dir === undefined ? undefined : join(dir, 'handoff.app-request.json')
}

/** 反向交接的应答（TUI 写：waiting / released / needs-ui）。 */
export function appAckPath(home, id) {
  const dir = sessionDir(home, id)
  return dir === undefined ? undefined : join(dir, 'handoff.app-ack.json')
}

export function readJson(path) {
  if (path === undefined || !existsSync(path)) return undefined
  try {
    return JSON.parse(readFileSync(path, 'utf8'))
  } catch {
    return undefined
  }
}

export function writeJson(path, value) {
  if (path === undefined) return
  try {
    mkdirSync(join(path, '..'), { recursive: true })
    writeFileSync(path, JSON.stringify(value))
  } catch {
    // 写不进去就只是没有协商，不影响会话本身
  }
}

export function removeFile(path) {
  if (path === undefined) return
  try {
    unlinkSync(path)
  } catch {
    // 已经不存在
  }
}

/** @typedef {'ui'|'app'} HandoffRequestFrom */
/** @typedef {'ui'|'peer'|'tui'} HandoffAckBy */
/** @typedef {'released'|'needs-ui'|'waiting'} HandoffAckStatus */

/**
 * @typedef {Object} HandoffRequest
 * @property {HandoffRequestFrom} from
 * @property {number} pid
 * @property {number} at
 */

/**
 * @typedef {Object} HandoffAck
 * @property {HandoffAckBy} by
 * @property {HandoffAckStatus} status
 * @property {number} at
 */

const REQUEST_FROM = new Set(['ui', 'app'])
const ACK_BY = new Set(['ui', 'peer', 'tui'])
const ACK_STATUS = new Set(['released', 'needs-ui', 'waiting'])

/** @param {unknown} value */
export function isHandoffRequest(value) {
  if (value === null || typeof value !== 'object') return false
  const record = /** @type {Record<string, unknown>} */ (value)
  return (
    REQUEST_FROM.has(record.from) &&
    Number.isInteger(record.pid) &&
    Number(record.pid) > 0 &&
    Number.isFinite(record.at)
  )
}

/** @param {unknown} value */
export function isHandoffAck(value) {
  if (value === null || typeof value !== 'object') return false
  const record = /** @type {Record<string, unknown>} */ (value)
  return ACK_BY.has(record.by) && ACK_STATUS.has(record.status) && Number.isFinite(record.at)
}
