/**
 * 桌面 App 侧的交接参与者（role: peer）。
 *
 * 它不接管终端、不渲染任何 UI，在 host 进程里做两件事：
 *
 *   A. 响应 TUI 的所有权请求（handoff.request.json）：TUI 用户输入 / 切到某会话时
 *      需要写锁，peer 看到请求后：
 *        1. 如果会话正在跑回合（agent.status === 'running'），先等这一轮自然结束
 *           （agent.whenIdle()）——绝不中途打断；请求方撤回请求也会立刻放弃等待。
 *        2. 回合结束（或本来就在空闲）后，再释放这个会话的写锁。
 *      释放写锁需要 dispose 掉那个 agent 的 handle，按能力从强到弱尝试：
 *        a. sessionController 上如果以后出现 close/release/abandon 之类的方法，直接调；
 *        b. 会话对象上如果有 detach()，调用它（旧的 dsh 版本里存在）；
 *        c. 当前 dsh（0.3.x）就找到该 agent 的 Cordis 生命周期 effect
 *           （agentLoop.lifecycle(<id>) / agentLoop.scope(<id>)）并只 dispose 这一个会话，
 *           这样 App Host 保持在跑，只是让出该会话的写锁；
 *        d. 都不行就写 ack { status: 'needs-ui' }，由 TUI 提示先关窗口。
 *
 *   B. 反向：App 端用户输入自然获取所有权。App 的 prompt / resume 走
 *      sessionController 的 resolveAgent；如果该会话此刻被 TUI 持有，内核返回
 *      session/writer-held。peer 拦截这个结果：写 handoff.app-request.json
 *      请 TUI 让出（TUI 空闲就让、跑回合就等回合结束，和 A 对称），然后轮询重试
 *      resolveAgent，拿到写锁后把结果照常返回，App 的发送就自然成功。
 *
 * 文件协议（与 TUI 侧约定，位置见 src/handoff.js）：
 *   - handoff.request.json / handoff.ack.json           TUI → App peer
 *   - handoff.app-request.json / handoff.app-ack.json   App peer → TUI
 *     ack.status: waiting（占用者正在收尾当前回合）→ released / needs-ui
 */
import { execFileSync } from 'node:child_process'
import { appendFileSync, existsSync, globSync } from 'node:fs'
import { join } from 'node:path'
import { ackPath, appAckPath, appRequestPath, readJson, removeFile, writeJson } from './handoff.js'

const POLL_MS = 150
const CORDIS_EFFECT = Symbol.for('cordis.effect')
const WAIT_POLL_MS = 100
/** App 端请求 TUI 让出：轮询间隔、无人应答的等待上限、整体等待上限（TUI 可能在跑长回合）。 */
const APP_POLL_MS = 120
const APP_ACK_TIMEOUT_MS = 4000
const APP_WAIT_MS = 10 * 60 * 1000
/** watch 桥接：轮询 TUI 写入的会话日志增量的间隔。 */
const WATCH_POLL_MS = 200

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
  // 诊断日志：桌面 host 的 logger 不进文件，用一个小文件记录 watch/交接关键节点
  const debugLog = (message) => {
    try {
      appendFileSync(join(home, 'tui-ink-peer.log'), `${new Date().toISOString()} ${message}\n`)
    } catch {
      // 写不了就算了
    }
  }
  /** 已处理过的请求时间戳，避免同一个 request 每次轮询都重新执行。 */
  const handled = new Map()
  /** 正在处理中的会话，避免并发重复释放。 */
  const pending = new Set()
  /** 正在被 TUI 持有、由 App peer 代为「watch」（桥接事件 + 去假 interrupted）的会话。 */
  const watched = new Set()
  /** 每个 watch 会话的日志增量桥。 */
  const bridges = new Map()
  /** 活跃会话 → 会话目录缓存（scan 每 150ms 跑一次，避免每次 glob 目录）。 */
  const dirCache = new Map()
  function cachedSessionDir(id) {
    const key = String(id)
    const cached = dirCache.get(key)
    if (cached !== undefined && existsSync(cached)) return cached
    const dir = sessionDir(home, key)
    if (dir === undefined) dirCache.delete(key)
    else dirCache.set(key, dir)
    return dir
  }

  /**
   * 当前 dsh 没有公开的"按会话释放"API，但 agent 的创建者在 Cordis 里注册了
   * 一个带标签的生命周期 effect；只调用这一个 effect 的 disposer 就会走完整的
   * teardown（cancel → whenIdle → scope dispose → data.close 释放 flock），
   * 不影响 App 里其他会话，也不会杀掉 Host 进程。
   */
  async function releaseViaLifecycleEffect(id) {
    const sid = String(id)
    const candidates = [
      ['sessionController', `agentLoop.lifecycle(${sid})`],
      ['agentLoop', `agentLoop.scope(${sid})`],
    ]
    for (const [service, label] of candidates) {
      let fiber
      try {
        const impl = ctx.reflect?._getImpl?.(service, false)
        fiber = impl?.ctx?.fiber
      } catch {
        continue
      }
      if (fiber?._disposables === undefined) continue
      for (const dispose of [...fiber._disposables]) {
        let meta
        try {
          meta = dispose?.[CORDIS_EFFECT]
        } catch {
          continue
        }
        if (meta?.label !== label) continue
        try {
          await dispose()
          log(`released ${sid} via Cordis effect ${label}`)
          return true
        } catch (error) {
          log(`Cordis effect ${label} failed: ${String(error)}`)
        }
      }
    }
    return false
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
    // 3) DSH 0.3.x 的 Cordis 生命周期 effect：只释放这一个会话
    if (await releaseViaLifecycleEffect(id)) return true
    return false
  }

  /**
   * 等这个回合跑完再让出；请求文件被撤回（TUI 关了/换会话了）就立刻放弃。
   * @returns {'idle' | 'withdrawn'}
   */
  function waitForIdleOrWithdraw(agent, requestFile) {
    return new Promise((resolve) => {
      let settled = false
      const finish = (why) => {
        if (settled) return
        settled = true
        clearInterval(timer)
        resolve(why)
      }
      const timer = setInterval(() => {
        if (!existsSync(requestFile)) finish('withdrawn')
      }, WAIT_POLL_MS)
      try {
        Promise.resolve(agent.whenIdle?.()).then(
          () => finish('idle'),
          () => finish('idle'),
        )
      } catch {
        finish('idle')
      }
    })
  }

  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

  // ── App 端 watch 桥接（TUI 持有写锁时，让 App 仍能实时看、不显示假「任务已停止」） ──

  /** ctx.inject 拿到的 sessionController（apply 时可能还没就绪，别只用 ctx.get 猜）。 */
  let injectedController
  function sessionControllerImpl() {
    if (injectedController !== undefined) return injectedController
    try {
      return ctx.reflect?._getImpl?.('sessionController', false) ?? ctx.get('sessionController')
    } catch {
      return ctx.get('sessionController')
    }
  }

  function isLiveHere(id) {
    try {
      return ctx.agents?.get?.(id) !== undefined
    } catch {
      return false
    }
  }

  /** 谁持有该会话的写锁（lsof 查 session.lock）。 */
  function lockHolders(id) {
    const dir = sessionDir(home, String(id))
    if (dir === undefined) return []
    try {
      const out = execFileSync('lsof', ['-t', join(dir, 'session.lock')], { encoding: 'utf8' })
      return out
        .split('\n')
        .map((line) => Number.parseInt(line.trim(), 10))
        .filter((pid) => Number.isInteger(pid) && pid > 0)
    } catch {
      return []
    }
  }

  /**
   * 冷读观测会把「未闭合的回合」在内存里补成 turn/end interrupted（本意是崩溃恢复）。
   * 但被 TUI 持有、正在跑的会话并不是崩溃：把它切掉，让 App 看到真实的活动回合。
   */
  function wrapObservation(obs) {
    const n = obs?.persistedEventCount
    if (n === undefined || obs.events === undefined || obs.events.length <= n) return obs
    const events = obs.events.slice(0, n)
    const cursor = events.length > 0 ? events[events.length - 1].seq : -1
    const wrap = (inner) => {
      let disposed = false
      const projections =
        inner.projections === undefined ? undefined : { ...inner.projections, asOfSeq: cursor }
      return {
        source: inner.source,
        header: inner.header,
        inheritedEventCount: inner.inheritedEventCount,
        persistedEventCount: n,
        events,
        cursor,
        revision: inner.revision,
        ...(projections === undefined ? {} : { projections }),
        data: inner.data,
        retain: () => wrap(inner.retain()),
        [Symbol.dispose]: () => {
          if (disposed) return
          disposed = true
          inner[Symbol.dispose]()
        },
      }
    }
    return wrap(obs)
  }

  /** 给 sessionQuery 的 observation reader 打补丁：watch 中的会话返回不带合成 closers 的观测。 */
  function patchObservationForWatch() {
    let sq
    try {
      sq = ctx.reflect?._getImpl?.('sessionQuery', false) ?? ctx.get('sessionQuery')
    } catch {
      sq = ctx.get('sessionQuery')
    }
    if (sq === undefined) {
      debugLog('patchObservationForWatch skipped: no sessionQuery')
      return
    }
    const reader = sq._observations
    const target = reader !== undefined && typeof reader.read === 'function' ? reader : undefined
    if (target === undefined) {
      if (typeof sq.observeSession !== 'function' || sq.__dshTuiInkWatched === true) return
      sq.__dshTuiInkWatched = true
      const original = sq.observeSession.bind(sq)
      sq.observeSession = async (sessionId, options) => {
        const obs = await original(sessionId, options)
        if (!watched.has(String(sessionId))) return obs
        try {
          return wrapObservation(obs)
        } catch {
          return obs
        }
      }
      log('installed watch observation patch (observeSession)')
      return
    }
    if (target.__dshTuiInkWatched === true) return
    target.__dshTuiInkWatched = true
    const originalRead = target.read.bind(target)
    target.read = async (sessionId, options) => {
      const obs = await originalRead(sessionId, options)
      if (!watched.has(String(sessionId))) return obs
      try {
        return wrapObservation(obs)
      } catch {
        return obs
      }
    }
    log('installed watch observation patch (strip synthetic interrupted closers)')
  }

  /** 进行中的 watch follow 计数（snapshot 还没到之前也先把会话标进 watched，让观测剥掉合成 closers）。 */
  const pendingFollows = new Map()

  function shouldWatchExternal(key) {
    if (isLiveHere(key)) return false
    const holders = lockHolders(key).filter((pid) => pid !== process.pid)
    return holders.length > 0
  }

  function beginFollowWatch(key) {
    watched.add(key)
    pendingFollows.set(key, (pendingFollows.get(key) ?? 0) + 1)
  }

  function endFollowWatch(key) {
    const count = (pendingFollows.get(key) ?? 0) - 1
    if (count > 0) pendingFollows.set(key, count)
    else pendingFollows.delete(key)
    if (!bridges.has(key) && !pendingFollows.has(key)) watched.delete(key)
  }

  /** App 打开一个不归本 host 拥有的会话时：若它被别的进程（TUI）拿着写锁，先按 watch 处理观测。 */
  function patchFollowForWatch() {
    const impl = sessionControllerImpl()
    const web = impl?.webController
    if (web === undefined || typeof web.follow !== 'function' || web.__dshTuiInkWatched === true) {
      debugLog(`patchFollowForWatch skipped: web=${web !== undefined}`)
      return
    }
    web.__dshTuiInkWatched = true
    const originalFollow = web.follow.bind(web)
    web.follow = (request, signal) => {
      const address = request?.address
      const key = address?.kind === 'session' ? String(address.sessionId) : undefined
      let watching = false
      if (key !== undefined) {
        try {
          watching = shouldWatchExternal(key)
          if (watching) beginFollowWatch(key)
        } catch {
          watching = false
        }
      }
      const inner = originalFollow(request, signal)
      if (!watching || key === undefined) return inner
      const startKey = key
      return (async function* watchFollow() {
        let started = false
        try {
          for await (const frame of inner) {
            if (!started && frame?.type === 'snapshot' && typeof frame.cursor === 'number') {
              started = true
              // 桥接从这份 snapshot 的 cursor 之后开始：与客户端 journal 的 nextExpectedSeq 严格对齐，
              // 否则中间漏掉的 seq 会让客户端 event stream 报 skipped seq，会话看起来「没了」
              startWatch(startKey, frame.cursor + 1)
              void republishSummary(startKey)
            }
            yield frame
          }
        } finally {
          endFollowWatch(startKey)
        }
      })()
    }
    log('installed watch follow patch')
  }

  /** 用 host 的冷会话列表重建一条 summary，把 watch 会话重新加回 App 的会话列表（agentAvailable:false）。 */
  async function republishSummary(id) {
    const key = String(id)
    debugLog(`republishSummary ${key}: enter watched=${watched.has(key)} live=${isLiveHere(key)}`)
    if (!watched.has(key)) return
    try {
      const impl = sessionControllerImpl()
      if (typeof impl?.list !== 'function') {
        debugLog(`republishSummary ${key}: no impl.list`)
        return
      }
      // 实际运行时的 SessionController.list(signal) 只收 signal，直接返回 summary 数组；
      // 兼容一下返回 { items } 的打包形态（早期源码声明）。
      const result = await impl.list(new AbortController().signal)
      const items = Array.isArray(result) ? result : (result?.items ?? [])
      const summary = items.find((item) => String(item.sessionId) === key)
      debugLog(`republishSummary ${key}: items=${items.length} found=${summary !== undefined} watched=${watched.has(key)} live=${isLiveHere(key)}`)
      if (summary !== undefined && watched.has(key) && !isLiveHere(key)) ctx.emit('api-session/added', summary)
    } catch (error) {
      debugLog(`republishSummary ${key}: error ${String(error)}`)
      log(`watch ${key}: summary refresh failed: ${String(error)}`)
    }
  }

  function emitWatchedEvent(id, event) {
    // 事件总线上的监听者大多只读 session.id（少数按 Session 对象做 Map 键，stub 自然不命中）
    const stub = { id }
    try {
      ctx.emit('session/event', stub, event)
    } catch (error) {
      log(`watch ${id}: session/event listener failed: ${String(error)}`)
    }
    if (event.type === 'turn/start') {
      try {
        ctx.emit('api-session/status', id, true)
      } catch {}
    } else if (event.type === 'turn/end') {
      try {
        ctx.emit('api-session/status', id, false)
      } catch {}
      void republishSummary(id)
    } else if (event.type === 'session/title') {
      void republishSummary(id)
    }
  }

  /**
   * 开始 watch 一个被 TUI 持有的会话：跟读日志增量并桥接进 host 的 session/event 总线。
   * @param id - 会话 id。
   * @param initialCursor - 从哪个 seq 开始桥接；App 原本持有该会话时传它最后看到的 next-seq
   *   （`agent.session.seq`），这样 App 现有 follow 流的事件序列保持连续；没给就从日志末尾开始。
   */
  function startWatch(id, initialCursor) {
    const key = String(id)
    watched.add(key)
    if (bridges.has(key)) return
    const bridge = {
      stopped: false,
      handle: null,
      cursor: Number.isInteger(initialCursor) ? initialCursor : null,
      tickBusy: false,
      timer: null,
    }
    const stop = () => {
      if (bridge.stopped) return
      bridge.stopped = true
      bridges.delete(key)
      watched.delete(key)
      if (bridge.timer !== null) clearInterval(bridge.timer)
      bridge.timer = null
      try {
        void bridge.handle?.close?.()?.catch?.(() => {})
      } catch {}
      bridge.handle = null
      log(`watch ${key}: stopped`)
    }
    const tick = async () => {
      if (bridge.stopped || bridge.tickBusy) return
      if (isLiveHere(key)) {
        debugLog(`watch ${key}: tick sees live here -> stop`)
        stop()
        return
      }
      if (sessionDir(home, key) === undefined) {
        stop()
        return
      }
      bridge.tickBusy = true
      try {
        if (bridge.handle === null) {
          const persistence = ctx.get('sessionPersistence')
          if (typeof persistence?.open !== 'function') return
          bridge.handle = await persistence.open(key, 'read')
        }
        if (bridge.cursor === null) {
          const sq = ctx.get('sessionQuery')
          if (typeof sq?.observeSession === 'function') {
            const obs = await sq.observeSession(key, { projectionMode: 'none' })
            bridge.cursor = (obs?.cursor ?? -1) + 1
            try {
              obs?.[Symbol.dispose]?.()
            } catch {}
          } else {
            bridge.cursor = 0
          }
        }
        const result = await bridge.handle.read(bridge.cursor, 200)
        const events = result?.events ?? []
        for (const event of events) {
          emitWatchedEvent(key, event)
          if (typeof event.seq === 'number') bridge.cursor = Math.max(bridge.cursor, event.seq + 1)
        }
      } catch (error) {
        // 读句柄失效：关掉下次重开，游标保留避免漏事件
        try {
          await bridge.handle?.close?.()
        } catch {}
        bridge.handle = null
        if (process.env.DSH_TUI_INK_DEBUG === '1') log(`watch ${key}: read failed: ${String(error)}`)
      } finally {
        bridge.tickBusy = false
      }
    }
    bridge.stop = stop
    bridge.tick = tick
    bridges.set(key, bridge)
    bridge.timer = setInterval(() => {
      void tick()
    }, WATCH_POLL_MS)
    void tick()
    debugLog(`watch ${key}: bridge started cursor=${bridge.cursor}`)
    log(`watch ${key}: started`)
  }


  /**
   * 等 TUI 让出会话：写 app-request，然后轮询重试 resolveAgent。
   * @returns resolveAgent 的结果（拿到写锁），或 undefined（放弃，原样返回 writer-held）。
   */
  async function waitForTuiYield(sessionId, original, dir) {
    const requestFile = join(dir, 'handoff.app-request.json')
    const ackFile = join(dir, 'handoff.app-ack.json')
    const startedAt = Date.now()
    removeFile(ackFile)
    writeJson(requestFile, { from: 'app', pid: process.pid, at: startedAt })
    log(`app input on ${sessionId}: asking TUI to yield`)
    debugLog(`app input on ${sessionId}: asking TUI to yield (writer-held)`)
    try {
      while (Date.now() - startedAt < APP_WAIT_MS) {
        await sleep(APP_POLL_MS)
        const result = await original(sessionId)
        if (result?.error?.code !== 'session/writer-held') {
          log(`app input on ${sessionId}: acquired after ${Date.now() - startedAt}ms`)
          debugLog(`app input on ${sessionId}: acquired after ${Date.now() - startedAt}ms`)
          return result
        }
        const ack = readJson(ackFile)
        if (ack?.status === 'needs-ui') {
          log(`app input on ${sessionId}: TUI cannot yield`)
          debugLog(`app input on ${sessionId}: TUI cannot yield`)
          return undefined
        }
        if (ack === undefined && Date.now() - startedAt > APP_ACK_TIMEOUT_MS) {
          log(`app input on ${sessionId}: no TUI response, giving up`)
          debugLog(`app input on ${sessionId}: no TUI response, giving up`)
          return undefined
        }
      }
      log(`app input on ${sessionId}: timed out waiting for TUI`)
      debugLog(`app input on ${sessionId}: timed out waiting for TUI`)
      return undefined
    } finally {
      removeFile(requestFile)
      removeFile(ackFile)
    }
  }

  /**
   * B. 拦截 sessionController 的 resolveAgent：遇到 session/writer-held 就请 TUI 让出，
   * 等它释放写锁后重试；这样 App 端输入和 TUI 端输入是同一套交接逻辑。
   */
  function installAppInputHook() {
    let impl
    try {
      impl = ctx.reflect?._getImpl?.('sessionController', false) ?? ctx.get('sessionController')
    } catch {
      impl = ctx.get('sessionController')
    }
    const controller = impl?.agents ?? ctx.get('sessionController')?.agents
    if (controller === undefined || typeof controller.resolveAgent !== 'function') {
      log('sessionController resolveAgent unavailable; App-input handoff disabled')
      debugLog('sessionController resolveAgent unavailable; app-input handoff disabled')
      return
    }
    if (controller.__dshTuiInkAppHook === true) return
    controller.__dshTuiInkAppHook = true
    debugLog('installed app-input hook')
    const original = controller.resolveAgent.bind(controller)
    const inflight = new Map()
    controller.resolveAgent = async (sessionId) => {
      const first = await original(sessionId)
      if (first?.error?.code !== 'session/writer-held') return first
      const dir = sessionDir(home, String(sessionId))
      if (dir === undefined) return first
      const key = String(sessionId)
      let job = inflight.get(key)
      if (job === undefined) {
        job = waitForTuiYield(key, original, dir).finally(() => inflight.delete(key))
        inflight.set(key, job)
      }
      const rescued = await job
      return rescued ?? first
    }
    log('installed App-input handoff hook (writer-held -> ask TUI to yield)')
  }

  function scan() {
    const live = ctx.agents?.list?.() ?? []
    for (const agent of live) {
      const id = agent?.id ?? agent?.session?.id
      if (id === undefined) continue
      const dir = cachedSessionDir(id)
      if (dir === undefined) continue
      const requestFile = join(dir, 'handoff.request.json')
      const request = readJson(requestFile)
      if (request === undefined || request?.from !== 'ui') continue
      // 自己 TUI 发的请求（刚接管成功但文件还没删）绝不能反过来把自己释放了
      if (request?.pid === process.pid) continue
      const at = request.at ?? 0
      if (handled.get(id) === at || pending.has(id)) continue
      handled.set(id, at)
      pending.add(id)
      debugLog(`handoff request for ${id} from pid ${request.pid} (agent status ${agent?.status})`)
      void (async () => {
        try {
          const ack = ackPath(home, id)
          // 正在跑回合：先等它自然结束，再让出（绝不中途打断）
          if (agent?.status === 'running') {
            writeJson(ack, { by: 'peer', status: 'waiting', at: Date.now() })
            log(`handoff for ${id}: waiting for the current turn to end`)
            const why = await waitForIdleOrWithdraw(agent, requestFile)
            if (why === 'withdrawn') {
              removeFile(ack)
              log(`handoff for ${id}: request withdrawn, keep the session`)
              return
            }
          }
          // 释放前记下 App 侧最后看到的 next-seq（session.seq = 最后事件 seq + 1）
          const nextSeq = typeof agent?.session?.seq === 'number' ? agent.session.seq : undefined
          // 释放前先拿一份 live summary：释放后 host 会发 api-session/removed，客户端会把会话从列表里删掉；
          // 我们用同一份 summary（agentAvailable→false）在释放后同步补发 api-session/added 把它加回来。
          let summaryBefore
          try {
            const impl = sessionControllerImpl()
            if (typeof impl?.summaryFor === 'function' && agent?.session !== undefined) summaryBefore = impl.summaryFor(agent.session)
          } catch (error) {
            debugLog(`summaryFor before release failed: ${String(error)}`)
          }
          const released = await tryRelease(agent)
          debugLog(`tryRelease ${id}: released=${released} nextSeq=${nextSeq} watched=${watched.has(id)} live=${isLiveHere(id)} summaryBefore=${summaryBefore !== undefined}`)
          writeJson(ack, {
            by: 'peer',
            status: released ? 'released' : 'needs-ui',
            at: Date.now(),
          })
          if (released) {
            removeFile(requestFile)
            startWatch(id, nextSeq)
            if (summaryBefore !== undefined) {
              try {
                ctx.emit('api-session/added', { ...summaryBefore, agentAvailable: false, running: false })
                debugLog(`emitted sync api-session/added for ${id}`)
              } catch (error) {
                debugLog(`sync api-session/added failed: ${String(error)}`)
              }
            }
            void republishSummary(id)
          }
          log(`handoff for ${id}: ${released ? 'released' : 'needs-ui'}`)
        } finally {
          pending.delete(id)
        }
      })()
    }
    // 清掉已消失会话的防抖记录
    const liveIds = new Set(live.map((agent) => String(agent?.id ?? agent?.session?.id)))
    for (const id of handled.keys()) {
      if (!liveIds.has(id)) handled.delete(id)
    }
    for (const id of dirCache.keys()) {
      if (!liveIds.has(id) && !bridges.has(id)) dirCache.delete(id)
    }
  }

  const timer = setInterval(scan, POLL_MS)
  ctx.effect(() => () => clearInterval(timer), 'dsh-tui-ink.peer.watch')

  // 插件 apply 的门槛只有 profileContext + agents：sessionController 是稍后由别的 fiber
  // 提供的（它的 webController 也才挂上）。apply 时用 ctx.get 可能拿不到，所以用
  // ctx.inject(['sessionController']) —— 等它真正就绪时回调再装这几处补丁。
  if (sessionControllerImpl()?.webController !== undefined) {
    installAppInputHook()
    patchObservationForWatch()
    patchFollowForWatch()
    debugLog('peer patches installed at apply')
  }
  if (typeof ctx.inject === 'function') {
    ctx.inject(['sessionController'], (scope) => {
      try {
        injectedController = scope.get('sessionController') ?? undefined
      } catch {
        injectedController = undefined
      }
      installAppInputHook()
      patchObservationForWatch()
      patchFollowForWatch()
      debugLog(`sessionController injected: impl=${injectedController !== undefined} web=${injectedController?.webController !== undefined}`)
      scope.effect(() => () => {
        injectedController = undefined
      }, 'dsh-tui-ink.peer.sessionController')
    })
  }
  ctx.effect(() => () => {
    for (const bridge of [...bridges.values()]) bridge.stop?.()
  }, 'dsh-tui-ink.peer.watch.bridge')
  debugLog(`peer ready pid=${process.pid} home=${home}`)
  log(`peer ready (home=${home})`)
}
