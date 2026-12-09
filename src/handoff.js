/**
 * 会话交接（handoff）的文件协议：放在会话目录里的两个小 JSON。
 *
 *   handoff.request.json  请求方写：{ from: 'ui'|'peer', pid, at, reason }
 *   handoff.ack.json      持有方写：{ by: 'ui'|'peer', status: 'released'|'needs-ui', at }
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
