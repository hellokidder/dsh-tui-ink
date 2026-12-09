/**
 * 桌面 App 侧的交接参与者（role: peer）。
 *
 * 它不接管终端、不渲染任何 UI，只在 host 进程里做一件事：盯着当前活着的会话
 * 有没有人请求交接。释放写锁真正需要 dispose 掉那个 agent 的 handle，而 DSH 目前
 * 没有把"按会话 id 释放"暴露成公开 API —— 所以我们按能力从强到弱尝试：
 *
 *   1. sessionController 上如果以后出现 close/release/abandon 之类的方法，直接调；
 *   2. 会话对象上如果有 detach()，调用它（旧的 dsh 版本里存在）；
 *   3. 都不行就写 ack { status: 'needs-ui' }，让 TUI 提示用户"在 App 里切走该会话"。
 *
 * 这样等 DSH 补上 API 时，peer 不需要改协议，只要第一种分支能命中即可。
 */
import { existsSync, globSync } from 'node:fs'
import { join } from 'node:path'
import { ackPath, readJson, removeFile, writeJson } from './handoff.js'

const POLL_MS = 600

function sessionDir(home, id) {
  try {
    return globSync(join(home, 'sessions', '*', id))[0]
  } catch {
    return undefined
  }
}

export function applyPeer(ctx, config = {}) {
  const home = ctx.get('profileContext')?.home ?? process.env.DSH_HOME ?? join(process.env.HOME ?? '', '.dsh')
  const log = (message) => {
    try {
      ctx.logger?.info?.(`dsh-tui-ink/peer: ${message}`)
    } catch {
      // 没有 logger 就静默
    }
  }

  /** 尝试释放一个活着的会话；返回是否真的释放了。 */
  async function tryRelease(agent) {
    const id = agent?.id ?? agent?.session?.id
    if (id === undefined) return false
    const controller = ctx.get('sessionController')
    const session = ctx.get('sessions')?.get?.(id)
    // 1) 未来可能出现的公开 API
    for (const name of ['close', 'release', 'abandon', 'dispose']) {
      const method = controller?.[name] ?? controller?.agents?.[name]
      if (typeof method === 'function') {
        try {
          await method.call(controller?.agents ?? controller, id)
          log(`released ${id} via sessionController.${name}()`)
          return true
        } catch (error) {
          log(`sessionController.${name}() failed: ${String(error)}`)
        }
      }
    }
    // 2) 老版本的会话 detach()
    if (typeof session?.detach === 'function') {
      try {
        session.detach()
        log(`released ${id} via session.detach()`)
        return true
      } catch (error) {
        log(`session.detach() failed: ${String(error)}`)
      }
    }
    return false
  }

  function scan() {
    const live = ctx.agents?.list?.() ?? []
    for (const agent of live) {
      const id = agent?.id ?? agent?.session?.id
      if (id === undefined) continue
      const dir = sessionDir(home, id)
      if (dir === undefined) continue
      const request = readJson(join(dir, 'handoff.request.json'))
      if (request === undefined || request?.from !== 'ui') continue
      void (async () => {
        const released = await tryRelease(agent)
        writeJson(ackPath(home, id), {
          by: 'peer',
          status: released ? 'released' : 'needs-ui',
          at: Date.now(),
        })
        if (released) removeFile(join(dir, 'handoff.request.json'))
        log(`handoff for ${id}: ${released ? 'released' : 'needs-ui'}`)
      })()
    }
  }

  const timer = setInterval(scan, POLL_MS)
  ctx.effect(() => () => clearInterval(timer), 'dsh-tui-ink.peer.watch')
  log(`peer ready (home=${home})`)
}
