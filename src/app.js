import { randomUUID } from 'node:crypto'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, globSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { appendFileSync, statSync, utimesSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isKeyRelease, matchesKey } from '@earendil-works/pi-tui'
import { resolveFd } from './autocomplete.js'
import { ackPath, readJson, removeFile, requestPath, writeJson } from './handoff.js'
import { KeyParser, Terminal } from './term.js'
import { renderMarkdown } from './markdown.js'
import { DEFAULT_CELL_ASPECT, FILLS, WhalePlayer, fitWhale } from './whale.js'
import {
  bold,
  cyan,
  dim,
  green,
  magenta,
  red,
  tailText,
  textWidth,
  sliceCells,
  charWidth,
  truncateAnsi,
  truncateText,
  visibleWidth,
  wrapText,
  yellow,
} from './text.js'

const MAX_ENTRIES = 3000

/** 把时间戳格式化成"刚刚 / 5m / 3h / 昨天 / 12-09"。 */
function relativeTime(time, now = Date.now()) {
  if (!Number.isFinite(time) || time <= 0) return ''
  const diff = Math.max(0, now - time)
  const minutes = Math.floor(diff / 60000)
  if (minutes < 1) return '刚刚'
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  if (hours < 24) return `${hours}h`
  const days = Math.floor(hours / 24)
  if (days < 7) return `${days}d`
  const date = new Date(time)
  const pad = (value) => String(value).padStart(2, '0')
  return `${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}`
}

/** 简单的模糊匹配：query 的字符按顺序出现在 text 里即可。 */
function fuzzyMatch(query, text) {
  if (query === '') return true
  let index = 0
  for (const ch of text) {
    if (ch === query[index]) index += 1
    if (index === query.length) return true
  }
  return false
}

/** 本地命令的补全描述（`/` 菜单里显示）。 */
const LOCAL_COMMANDS = [
  { name: 'help', description: '显示命令' },
  { name: 'model', description: '当前模型' },
  { name: 'resume', description: '选择会话（全屏 picker）' },
  { name: 'yield', description: '让出会话给其它窗口' },
  { name: 'takeover', description: '强占会话（结束占用进程）' },
  { name: 'logs', description: '查看 console 日志（TUI 期间被重定向）' },
  { name: 'reload', description: '热重载插件' },
  { name: 'orca', description: '播放虎鲸动画' },
  { name: 'style', description: '输入框样式 card/plain' },
  { name: 'aspect', description: '校准字符格比例' },
  { name: 'fill', description: '鲸鱼填充方式' },
  { name: 'clear', description: '清空转录' },
  { name: 'new', description: '新建会话' },
  { name: 'quit', description: '退出' },
]
const SELF = fileURLToPath(import.meta.url)
/** 热重载前记下当前会话，新实例启动时据此恢复（一次性）。 */
const reloadMarker = () => join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'tui-ink-reload.json')
// DSH_TUI_INK_DEBUG=1 时把收到的每个事件类型和载荷字段名追加到日志，
// 用来核对"这个事件到底长什么样"，不用靠猜。
const DEBUG_LOG = process.env.DSH_TUI_INK_DEBUG_LOG ?? '/tmp/dsh-tui-ink-events.log'
const SHOW_CURSOR = '\x1b[?25h'
const HIDE_CURSOR = '\x1b[?25l'

const SPINNER = ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏']

/**
 * 一台最小可用的终端 UI。
 *
 * 职责边界很清楚：它只做「把 ctx 上的事件变成字符、把按键变成 ctx 上的调用」。
 * 它不拥有 agent 生命周期（ctx.agents 拥有），也不拥有会话（session 拥有）。
 */
export class InkApp {
  constructor(ctx, config, options = {}) {
    this.ctx = ctx
    this.config = config ?? {}
    this.entries = []
    this.input = ''
    this.cursor = 0
    this.status = 'idle'
    this.statusDetail = ''
    this.modal = null
    this.scroll = 0
    this.sessionId = null
    this.session = null
    this.handle = null
    this.agent = null
    this.current = null
    this.usage = { input: 0, output: 0 }
    this.modelLabel = ''
    this.quitting = false
    this.frameTimer = null
    this.spinnerTimer = null
    this.spinnerFrame = 0
    this.disposers = []
    this.toolOpen = undefined
    this.toolEntries = new Map()
    this.git = null
    this.gitTimer = null
    this.contextCache = { at: 0, value: null }
    this.resumeList = undefined
    this.selection = null
    // 输入框样式：card（圆角卡片）或 plain（单行）；DSH_TUI_INK_COMPOSER 可覆盖
    this.composerStyle = process.env.DSH_TUI_INK_COMPOSER === 'plain' ? 'plain' : 'card'
    this.lastLines = []
    this.whale = new WhalePlayer()
    this.host = options.host ?? null
    this.inputParser = null
    this.editor = null
    this.fdPath = resolveFd()
    this.skills = []
    this.skillsAt = 0
    // 会话交接状态
    this.owner = true
    this.observing = false
    this.readHandle = null
    this.readCursor = 0
    this.observeTimer = null
    this.takeoverTimer = null
    this.pendingQueue = []
    this.picker = null
    this.lastActivity = Date.now()
    this.idleYieldSeconds = Number(process.env.DSH_TUI_INK_IDLE_YIELD ?? '0') || 0
    this.whaleTimer = null
    this.whaleSplash = false
    this.whaleWasActive = false
    // 终端字体不同，字符格子高宽比不同；算错了鲸鱼会被拉长
    this.cellAspect = Number(process.env.DSH_TUI_INK_CELL_ASPECT) || DEFAULT_CELL_ASPECT
    // 显式给了环境变量或 /aspect 手调过，就别让自动测量覆盖
    this.aspectLocked = Number(process.env.DSH_TUI_INK_CELL_ASPECT) > 0
    this.aspectSource = this.aspectLocked ? 'env' : 'default'
    const envFill = process.env.DSH_TUI_INK_WHALE_FILL
    this.whaleFill = FILLS.includes(envFill) ? envFill : 'braille'
    // 测试缝：无 TTY 时可注入一个假的 Terminal（见 dev/preview.mjs）
    this.term =
      options.term ??
      new Terminal({
        onKey: (key) => this.handleKey(key),
        onResize: () => this.requestRender(),
        onDevice: (params) => this.onDeviceReport(params),
      })
  }

  // ── 生命周期 ────────────────────────────────────────────────────────────

  async start() {
    if (this.host !== null) {
      this.host.start()
    } else {
      this.term.start()
      // 问终端要像素尺寸：回了就按真实格子比例重算，不回就用默认 2.6
      this.term.queryMetrics?.()
    }
    this.subscribe()
    if (this.idleYieldSeconds > 0) {
      this.idleTimer = setInterval(() => {
        void this.maybeIdleYield()
      }, 5000)
    }
    this.spinnerTimer = setInterval(() => {
      if (this.status === 'running' || this.modal !== null) {
        this.spinnerFrame += 1
        this.requestRender()
      }
    }, 160)
    const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.()
    if (selection) this.modelLabel = `${selection.provider}/${selection.model}`
    // 欢迎行带上源码的修改时间：一眼就能看出跑的是不是最新代码
    let build = '未知'
    try {
      const mtime = statSync(SELF).mtime
      const pad = (value) => String(value).padStart(2, '0')
      build = `${pad(mtime.getMonth() + 1)}-${pad(mtime.getDate())} ${pad(mtime.getHours())}:${pad(mtime.getMinutes())}`
    } catch {
      // 读不到就保持"未知"：这只是诊断信息
    }
    // /reload 之前写下的会话标记：恢复它，做到"热重载不丢对话"
    try {
      const marker = reloadMarker()
      if (existsSync(marker)) {
        const payload = JSON.parse(readFileSync(marker, 'utf8'))
        unlinkSync(marker)
        if (typeof payload.sessionId === 'string' && payload.sessionId !== '') {
          await this.resumeSession(payload.sessionId)
        }
      }
    } catch (error) {
      this.push('error', `热重载恢复失败：${describeError(error)}`)
    }
    this.push('info', `dsh-tui-ink · build ${build} · /help 看命令 · Ctrl+C 退出`)
    // 和网页端首页一样：进来自动播一次鲸鱼跃起；/whale 可以重播
    this.refreshGit()
    this.whale.play()
    this.whaleTimer = setInterval(() => {
      const active = this.whale.active
      if (active || this.whaleWasActive) this.requestRender()
      if (active) this.whaleWasActive = true
      else if (this.whaleWasActive) {
        // 最后一帧：把 splash 收掉，再重绘一次，画面回到会话
        this.whaleWasActive = false
        this.whaleSplash = false
      }
    }, 40)
    this.requestRender()
  }

  subscribe() {
    const on = (name, handler) => {
      const off = this.ctx.on(name, handler)
      if (typeof off === 'function') this.disposers.push(off)
    }
    on('agent/status', ({ agent, status }) => {
      if (!this.isMine(agent)) return
      this.status = status === 'running' ? 'running' : 'idle'
      this.requestRender()
    })
    on('agent/assistant-stream', ({ agent, frame }) => this.onStream(agent, frame))
    on('agent/error', ({ agent, error }) => {
      if (!this.isMine(agent)) return
      this.push('error', `运行错误：${describeError(error)}`)
    })
    on('session/event', (session, event) => {
      if (this.sessionId === null || String(session.id) !== String(this.sessionId)) return
      this.onEvent(event)
    })
    on('approval/request', (request, next) => this.onApproval(request, next))
    on('user-questions/request', (request, next) => this.onQuestion(request, next))
  }

  isMine(agent) {
    if (this.sessionId === null || agent === undefined) return false
    return String(agent.session?.id) === String(this.sessionId)
  }

  /** 幂等收尾：quit 先调一次，effect disposer 再调一次也没事。 */
  async shutdown() {
    clearTimeout(this.frameTimer)
    clearInterval(this.spinnerTimer)
    clearInterval(this.whaleTimer)
    this.frameTimer = null
    this.spinnerTimer = null
    this.whaleTimer = null
    this.resolveModal('cancelled')
    this.stopObserving()
    this.closePicker()
    if (this.takeoverTimer !== null) clearInterval(this.takeoverTimer)
    this.takeoverTimer = null
    this.clearHandoff()
    for (const off of this.disposers.splice(0)) {
      try {
        off()
      } catch {}
    }
    if (this.host !== null && this.host.kind === 'pi') this.host.stop()
    else this.term.stop()
    try {
      await this.handle?.dispose?.()
    } catch {}
    this.handle = null
    this.agent = null
    try {
      if (this.session !== null) await this.ctx.get('sessions')?.flush?.(this.session)
    } catch {}
  }

  // ── agent 桥 ────────────────────────────────────────────────────────────

  async ensureAgent() {
    if (this.agent !== null) return this.agent
    const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.()
    this.sessionId = `session-${randomUUID()}`
    if (selection) this.modelLabel = `${selection.provider}/${selection.model}`
    this.handle = await this.ctx.agents.create({
      sessionId: this.sessionId,
      meta: { cwd: process.cwd() },
      agentOptions: selection ? { ...selection } : undefined,
    })
    this.agent = this.handle.agent
    this.session = this.agent.session
    this.refreshGit()
    return this.agent
  }

  async submit(rawText) {
    // 只读观测中：消息先排队，等接管成功后按序发出
    if (this.observing && this.agent === null) {
      const queued = String(rawText ?? '').trim()
      if (queued === '') return
      this.pendingQueue.push(queued)
      this.push('info', `已排队（${this.pendingQueue.length}）：${queued.slice(0, 40)}`)
      this.requestTakeover()
      this.requestRender()
      return
    }
    const source = rawText ?? (this.editor !== null ? this.editor.getText() : this.input)
    const text = source.trim()
    if (text === '') return
    this.input = ''
    if (this.editor !== null) this.editor.setText('')
    this.cursor = 0
    this.scroll = 0
    if (text.startsWith('/')) {
      const name = text.slice(1).split(/\s+/)[0] ?? ''
      if (this.isLocalCommand(name)) {
        await this.runCommand(text)
        return
      }
      // 宿主命令（ctx.commands）走命令通道；技能/普通文本则作为用户消息发给模型
      try {
        const agent = await this.ensureAgent()
        const registry = this.ctx.get('commands')
        const known = typeof registry?.find === 'function' ? registry.find(agent, name) : undefined
        if (known !== undefined && typeof registry?.execute === 'function') {
          const controller = new AbortController()
          const execution = await registry.execute(agent, text, [], controller.signal)
          const result = execution?.result
          if (result?.text !== undefined) this.push(result.kind === 'error' ? 'error' : 'info', result.text)
          this.requestRender()
          return
        }
      } catch (error) {
        this.push('error', `命令执行失败：${describeError(error)}`)
        return
      }
    }
    this.editor?.addToHistory?.(text)
    this.push('user', text)
    this.requestRender()
    try {
      const agent = await this.ensureAgent()
      this.status = 'running'
      // createUserMessage 的实现就是 { ...input, id: randomUUID(), role: 'user' } 再深冻结；
      // 这里照着造，省掉一个对宿主包的直接 import（开发期用覆盖层加载时解析不到）。
      const message = deepFreeze({
        id: randomUUID(),
        role: 'user',
        content: [{ type: 'text', text }],
        source: { kind: 'user' },
      })
      agent.followup(message)
    } catch (error) {
      this.status = 'idle'
      this.push('error', `发送失败：${describeError(error)}`)
    }
  }

  async runCommand(line) {
    const [name, ...rest] = line.slice(1).trim().split(/\s+/)
    const argument = rest.join(' ')
    switch (name) {
      case 'help':
        this.push('info', '可用命令：/help /model /clear /new /resume /yield /takeover /logs /reload /orca /style /aspect /fill /quit')
        break
      case 'model':
        this.push('info', `当前模型：${this.modelLabel || '(未选择)'}`)
        break
      case 'clear':
        this.entries = []
        this.scroll = 0
        break
      case 'resume': {
        if (argument.trim() === '') {
          await this.openPicker()
          break
        }
        const sessions = await this.listSessions()
        const force = /(?:^|\s)--?force(?:\s|$)/.test(argument)
        const observe = /(?:^|\s)--?observe(?:\s|$)/.test(argument)
        const cleaned = argument.replace(/(?:^|\s)--?(?:force|observe)(?:\s|$)/g, ' ').trim()
        if (cleaned === '') {
          await this.openPicker()
          break
        }
        let target = cleaned
        // 序号永远按"刚拉到的列表"解析，避免没先跑 /resume 时把 "2" 当成 session id
        const shown = sessions.slice(0, 10)
        if (/^\d+$/.test(target)) {
          const record = shown[Number.parseInt(target, 10) - 1]
          if (record === undefined) {
            this.push('error', `没有第 ${target} 个会话（列表里共 ${shown.length} 个，总计 ${sessions.length} 个）`)
            break
          }
          target = String(record.header.id)
        } else {
          const match = sessions.find((record) => String(record.header.id).startsWith(target))
          if (match !== undefined) target = String(match.header.id)
        }
        try {
          await this.resumeSession(target, { force, observe })
        } catch (error) {
          this.push('error', `恢复失败：${describeError(error)}`)
        }
        break
      }
      case 'yield': {
        if (this.agent === null) {
          this.push('info', '当前没有持有会话（已经处于观测模式）')
          break
        }
        const id = this.sessionId
        await this.yieldSession(`已让出会话 ${shortId(id)}；其它窗口现在可以写入，你输入内容时会自动请求接管`)
        break
      }
      case 'logs': {
        const file = join(this.dshHome(), 'tui-ink-console.log')
        try {
          const lines = readFileSync(file, 'utf8').trim().split('\n').filter((line) => line !== '').slice(-10)
          if (lines.length === 0) this.push('info', 'console 日志是空的')
          for (const line of lines) this.push('info', line)
        } catch {
          this.push('info', 'console 日志不存在（TUI 运行期间的 console.* 会写进这里）')
        }
        break
      }
      case 'takeover':
      case 'steal':
      case 'force': {
        const target = argument.trim()
        if (target === '') {
          if (this.sessionId === null) {
            this.push('error', '没有目标会话：/takeover <序号|id>，或先在 picker 里选中一个会话')
            break
          }
          await this.takeoverSession(this.sessionId)
          break
        }
        const sessions = await this.listSessions()
        let resolved = target
        if (/^\d+$/.test(resolved)) {
          const record = sessions.slice(0, 10)[Number.parseInt(resolved, 10) - 1]
          if (record === undefined) {
            this.push('error', `没有第 ${target} 个会话（列表里共 ${Math.min(10, sessions.length)} 个，总计 ${sessions.length} 个）`)
            break
          }
          resolved = String(record.header.id)
        } else {
          const match = sessions.find((record) => String(record.header.id).startsWith(resolved))
          if (match !== undefined) resolved = String(match.header.id)
        }
        await this.takeoverSession(resolved)
        break
      }
      case 'reload': {
        // 宿主 HMR 在监听本目录时，碰一下入口文件的 mtime 就会卸载重载本插件。
        // 没带 dev/hmr.yml 启动时它只是个无副作用的空操作。
        try {
          const marker = reloadMarker()
          mkdirSync(dirname(marker), { recursive: true })
          writeFileSync(marker, JSON.stringify({ sessionId: this.sessionId }))
          const now = new Date()
          utimesSync(SELF, now, now)
          this.push('info', '热重载：已触发，新实例会自动恢复当前会话')
        } catch (error) {
          this.push('error', `热重载失败：${describeError(error)}`)
        }
        break
      }
      case 'style': {
        if (argument === 'card' || argument === 'plain') {
          this.composerStyle = argument
        }
        this.push('info', `输入框样式：${this.composerStyle}（/style card 或 /style plain）`)
        break
      }
      case 'fill': {
        if (argument !== '') {
          if (!FILLS.includes(argument)) {
            this.push('error', `不认识的填充方式：${argument}（可选：${FILLS.join(' / ')}）`)
            break
          }
          this.whaleFill = argument
          this.whale.cache = { index: -1, cols: 0, rows: 0, lines: [] }
        }
        this.push('info', `当前填充：${this.whaleFill}（可选：${FILLS.join(' / ')}；/fill quad 这样切换）`)
        break
      }
      case 'aspect': {
        const value = Number.parseFloat(argument)
        if (Number.isFinite(value)) {
          this.aspectLocked = true
          this.aspectSource = 'manual'
          this.cellAspect = Math.min(4, Math.max(1.2, value))
          this.whale.cache = { index: -1, cols: 0, rows: 0, lines: [] }
        }
        const source = { auto: '自动测量', env: '环境变量', manual: '手动设定', default: '默认值' }[this.aspectSource] ?? this.aspectSource
        this.push('info', `字符格高宽比 ${this.cellAspect}（来源：${source}；下面这个方块看上去应该是正方形，不对就 /aspect 2.4 这样调）`)
        const side = 20
        const rows = Math.max(1, Math.round(side / this.cellAspect))
        for (let i = 0; i < rows; i++) this.push('info', '█'.repeat(side))
        break
      }
      case 'orca':
      case 'whale':
        // 显式播放时盖住正文 5.7 秒（splash），结束自动恢复
        this.whaleSplash = true
        this.whale.play()
        break
      case 'new':
        await this.resetAgent()
        this.entries = []
        this.push('info', '已开启新会话')
        break
      case 'quit':
      case 'exit':
        await this.quit(0)
        return
      default:
        this.push('error', `未知命令：/${name || ''}`)
        break
    }
    this.requestRender()
  }

  async resetAgent() {
    try {
      await this.handle?.dispose?.()
    } catch {}
    this.handle = null
    this.agent = null
    this.session = null
    this.sessionId = null
    this.current = null
    this.status = 'idle'
  }

  // ── 事件 → 条目 ─────────────────────────────────────────────────────────

  /** 从投影缓存里读标题和运行状态（避免为了列表去折每条会话的日志）。 */
  cachedSessionInfo(id) {
    const file = join(this.dshHome(), 'storages', 'session_projcache', 'sessions', `${id}.json`)
    try {
      const data = JSON.parse(readFileSync(file, 'utf8'))
      const rows = data?.record?.rows ?? {}
      const title = rows.title?.val
      const open = rows.turnBoundary?.val?.openTurnStartSeq
      return {
        title: typeof title === 'string' && title !== '' ? title : undefined,
        running: open !== undefined && open !== null,
      }
    } catch {
      return undefined
    }
  }

  /** 列出可恢复的顶层会话（优先 sessionQuery，退回 sessionPersistence）。 */
  async listSessions() {
    const records = []
    const query = this.ctx.get('sessionQuery')
    if (query?.listSessions !== undefined) {
      try {
        for (const record of await query.listSessions()) records.push(record)
      } catch {
        // 查询服务不可用时退回持久化列表
      }
    }
    if (records.length === 0) {
      const persistence = this.ctx.get('sessionPersistence')
      if (persistence?.list !== undefined) {
        try {
          for (const snapshot of await persistence.list()) {
            records.push({ header: snapshot.header, live: false, persisted: true })
          }
        } catch {
          // 没有持久化后端就返回空列表
        }
      }
    }
    const list = records.filter((record) => record.header?.origin !== 'subagent')
    // 最后写入时间直接取会话日志的 mtime（一次 glob 建表，不逐条 stat）
    const updated = new Map()
    try {
      for (const file of globSync(join(this.dshHome(), 'sessions', '*', '*', 'session.v4.jsonl.zstd'))) {
        const id = file.split('/').slice(-2)[0]
        try {
          updated.set(id, statSync(file).mtimeMs)
        } catch {
          // 文件刚好被删就跳过
        }
      }
    } catch {
      // 没有会话目录就用创建时间
    }
    for (const record of list) {
      record.updatedAt = updated.get(String(record.header.id)) ?? record.header.createdAt ?? 0
    }
    list.sort((a, b) => (b.updatedAt ?? 0) - (a.updatedAt ?? 0))
    // 标题/运行状态优先读投影缓存（快）；只有缓存缺失的前 20 条才回退折日志
    for (const record of list) {
      const info = this.cachedSessionInfo(record.header.id)
      if (info?.title !== undefined) record.title = info.title
      if (info?.running === true) record.running = true
    }
    const missing = list.filter((record) => record.title === undefined).slice(0, 20)
    if (missing.length > 0 && typeof query?.readTitleSnapshots === 'function') {
      try {
        const results = await query.readTitleSnapshots(missing.map((record) => record.header.id))
        const titles = new Map()
        for (const result of results) {
          if (result?.status !== 'fulfilled') continue
          const title = result.value?.title?.title
          if (typeof title === 'string' && title !== '') titles.set(String(result.sessionId), title)
        }
        for (const record of missing) {
          const title = titles.get(String(record.header.id))
          if (title !== undefined) record.title = title
        }
      } catch {
        // 标题服务不可用时不显示标题
      }
    }
    return list
  }

  /**
   * 恢复一个已持久化的会话：先读历史事件，再 resume 出 agent，最后重放。
   * @param id - 会话 id。
   */
  async resumeSession(id, options = {}) {
    if (this.sessionId === id && this.agent !== null) {
      this.push('info', '已经是当前会话')
      this.requestRender()
      return
    }
    let events = []
    let header
    try {
      const snapshot = await this.ctx.get('sessionQuery')?.readSession?.(id)
      if (snapshot !== undefined && snapshot !== null) {
        events = snapshot.events ?? []
        header = snapshot.session
      }
    } catch {
      // 读不到历史就只恢复会话本身
    }
    // 本进程里已经活着（比如刚被这个 TUI 恢复过）：直接接上，不要重复 resume
    const live = this.ctx.agents.get(id)
    let handle
    if (live === undefined) {
      const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.()
      try {
        handle = await this.ctx.agents.resume({
          resumeSessionId: id,
          agentOptions: selection ? { ...selection } : undefined,
        })
      } catch (error) {
        const message = describeError(error)
        if (/already owned by an active write handle/.test(message)) {
          const holders = this.lockHolders(id).filter((pid) => pid !== process.pid)
          if (options.force === true && holders.length > 0) {
            this.push('info', `正在结束占用进程 ${holders.join(', ')} 以释放 ${shortId(id)}…`)
            this.requestRender()
            const freed = await this.releaseLock(id)
            if (!freed) {
              this.push('error', `结束进程后锁仍被占用：${holders.join(', ')}（可以手动 kill 后再 /resume）`)
              this.requestRender()
              return
            }
            handle = await this.ctx.agents.resume({
              resumeSessionId: id,
              agentOptions: selection ? { ...selection } : undefined,
            })
          } else {
            if (options.observe === true) {
              // 只读观测 + 排队：对方让出后自动接管
              await this.startObserving(id)
              this.requestTakeover()
              this.push('info', `已进入观测模式（${shortId(id)}）；输入内容会先排队，等对方让出后自动发送`)
              this.requestRender()
              return
            }
            if (holders.length > 0) {
              const who = holders.map((pid) => `${pid}（${this.processCommand(pid)}）`).join('、')
              this.push(
                'error',
                `会话 ${shortId(id)} 正被进程 ${who} 占用；关掉那个窗口，或用 /resume ${shortId(id)} --force 结束它，或 /resume ${shortId(id)} --observe 只读排队`,
              )
            } else {
              this.push('error', `会话 ${shortId(id)} 正被另一个窗口占用（Web 或另一个 TUI）：先关掉那边再恢复，或加 --observe 只读排队`)
            }
            this.requestRender()
            return
          }
        } else {
          throw error
        }
      }
    }
    await this.resetAgent()
    this.entries = []
    this.usage = { input: 0, output: 0 }
    this.toolEntries = new Map()
    this.current = null
    this.agent = handle?.agent ?? live
    this.session = this.agent.session
    this.sessionId = id
    this.handle = handle ?? null
    this.refreshGit()
    if (events.length === 0) {
      const local = this.session.snapshotEvents?.()
      if (Array.isArray(local)) events = local
    }
    for (const event of events) this.replayEvent(event)
    const project = (header?.cwd ?? this.currentCwd()).split('/').filter((part) => part !== '').pop() ?? ''
    const verb = live === undefined ? '已恢复会话' : '已接上正在运行的会话'
    this.push('info', `${verb} ${shortId(id)} · ${project} · 历史 ${events.length} 条，继续输入即可`)
    this.requestRender()
  }

  /** 把一条历史事件画进转录（只处理用户可见的那几类）。 */
  replayEvent(event) {
    const data = event.data
    if (data === undefined) return
    switch (event.type) {
      case 'user/message': {
        if (data.source?.kind !== 'user') return
        const text = extractText(data)
        if (text !== '') this.push('user', text)
        return
      }
      case 'assistant/message': {
        const text = extractText(data.message)
        if (text !== '') this.push('assistant', text, { markdown: true })
        if (data.usage) {
          this.usage.input += data.usage.inputTokens ?? 0
          this.usage.output += data.usage.outputTokens ?? 0
        }
        return
      }
      case 'tool/call': {
        const label = `${data.name ?? 'tool'} ${formatArguments(data.arguments)}`.trim()
        this.push('tool', label)
        this.toolEntries.set(data.callId, this.entries[this.entries.length - 1])
        return
      }
      case 'tool/result': {
        const callId = data.message?.toolCallId
        const entry = this.toolEntries.get(callId)
        if (entry !== undefined) {
          this.toolEntries.delete(callId)
          entry.text = `${data.error ? '✗' : '✓'} ${entry.text.replace(/^[✓✗] /, '')}`
          entry.kind = data.error ? 'error' : 'tool-done'
        }
        return
      }
      default:
        return
    }
  }

  onStream(agent, frame) {
    if (!this.isMine(agent)) return
    if (frame.type === 'chunk') {
      const chunk = frame.chunk
      if (chunk?.type !== 'text-delta' || !chunk.text) return
      if (this.current === null) {
        this.current = { kind: 'assistant', text: '', streaming: true, markdown: true }
        this.entries.push(this.current)
        this.trimEntries()
      }
      this.current.text += chunk.text
      this.requestRender()
    }
  }

  onEvent(event) {
    // 会话事件的载荷在 event.data 里（SessionEvent = { type, seq, time, data }）
    const data = event.data
    this.lastActivity = Date.now()
    if (process.env.DSH_TUI_INK_DEBUG === '1') {
      try {
        appendFileSync(DEBUG_LOG, `${new Date().toISOString()} ${event.type} ${JSON.stringify(Object.keys(data ?? {}))}\n`)
      } catch {
        // 调试日志写不进去不影响 UI
      }
    }
    if (data === undefined) return
    switch (event.type) {
      case 'turn/start':
        this.status = 'running'
        this.requestRender()
        break
      case 'assistant/message': {
        const text = extractText(data.message)
        if (this.current !== null) {
          if (this.current.text === '') this.current.text = text
          this.current.streaming = false
          this.current = null
        } else if (text !== '') {
          this.push('assistant', text, { markdown: true })
        }
        if (data.usage) {
          this.usage.input += data.usage.inputTokens ?? 0
          this.usage.output += data.usage.outputTokens ?? 0
        }
        this.requestRender()
        break
      }
      case 'tool/call':
        this.push('tool', `${data.name} ${formatArguments(data.arguments)}`)
        this.toolOpen = this.entries.length - 1
        break
      case 'tool/result': {
        const entry = this.entries[this.toolOpen]
        if (entry !== undefined && entry.kind === 'tool') {
          entry.text = `${data.error ? '✗' : '✓'} ${entry.text.replace(/^[✓✗] /, '')}`
          entry.kind = data.error ? 'error' : 'tool-done'
          this.toolOpen = undefined
        }
        this.requestRender()
        break
      }
      case 'turn/end':
        this.status = 'idle'
        this.current = null
        this.pushTurnEnd(data.reason)
        this.refreshGit()
        this.requestRender()
        break
      default:
        break
    }
  }

  pushTurnEnd(reason) {
    switch (reason?.kind) {
      case 'completed':
        return
      case 'interrupted':
        this.push('info', '⏹ 已中断')
        return
      case 'aborted':
        this.push('info', '⏹ 已取消')
        return
      case 'error':
        this.push('error', describeError(reason.error))
        return
      case 'blocked':
        this.push('error', '被拦截')
        return
      case 'max-tokens':
        this.push('error', '达到输出上限')
        return
      default:
        this.push('info', `（turn 结束：${reason?.kind ?? 'unknown'}）`)
        return
    }
  }

  // ── 交互接缝：审批与提问 ────────────────────────────────────────────────

  onApproval(request, next) {
    if (request.agent === undefined || String(request.agent.session?.id) !== String(this.sessionId)) {
      return next()
    }
    return new Promise((resolve) => {
      const onAbort = () => this.resolveModal('cancelled')
      request.signal?.addEventListener?.('abort', onAbort, { once: true })
      this.modal = {
        type: 'approval',
        request,
        finish: (outcome) => {
          request.signal?.removeEventListener?.('abort', onAbort)
          this.modal = null
          this.requestRender()
          resolve(outcome)
        },
      }
      this.requestRender()
    })
  }

  onQuestion(request, next) {
    if (request.agent === undefined || String(request.agent.session?.id) !== String(this.sessionId)) {
      return next()
    }
    return new Promise((resolve) => {
      this.modal = {
        type: 'question',
        request,
        index: 0,
        typed: '',
        finish: (answer) => {
          this.modal = null
          this.requestRender()
          resolve(answer)
        },
      }
      this.requestRender()
    })
  }

  resolveModal(outcome) {
    const modal = this.modal
    if (modal === null) return
    if (modal.type === 'approval') {
      modal.finish(outcome)
      return
    }
    modal.finish(declineAll(modal.request.questions))
  }

  // ── 键盘 ────────────────────────────────────────────────────────────────

  /** DSH 家目录（会话存储从这里往下找）。 */
  dshHome() {
    return this.ctx.get('profileContext')?.home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh')
  }

  /** 会话目录里的内核写锁文件（POSIX flock）。 */
  sessionLockPaths(id) {
    try {
      return globSync(join(this.dshHome(), 'sessions', '*', id, 'session.lock'))
    } catch {
      return []
    }
  }

  /** 哪些进程持有这把锁（lsof）。 */
  lockHolders(id) {
    const holders = []
    for (const lockPath of this.sessionLockPaths(id)) {
      try {
        const out = execFileSync('lsof', ['-t', lockPath], { encoding: 'utf8' })
        for (const line of out.split('\n')) {
          const pid = Number.parseInt(line.trim(), 10)
          if (Number.isInteger(pid) && pid > 0 && !holders.includes(pid)) holders.push(pid)
        }
      } catch {
        // lsof 没有输出（没人持有）或系统没有 lsof
      }
    }
    return holders
  }

  /** 进程命令行，用来告诉用户要结束的是谁。 */
  processCommand(pid) {
    try {
      return execFileSync('ps', ['-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    } catch {
      return '(未知进程)'
    }
  }

  /** 结束占用者并等锁释放；返回是否成功释放。 */
  async releaseLock(id) {
    const holders = this.lockHolders(id).filter((pid) => pid !== process.pid)
    for (const pid of holders) {
      try {
        process.kill(pid, 'SIGTERM')
      } catch {
        // 进程可能已经退出
      }
    }
    const deadline = Date.now() + 4000
    while (Date.now() < deadline) {
      if (this.lockHolders(id).filter((pid) => pid !== process.pid).length === 0) return true
      await new Promise((resolve) => setTimeout(resolve, 120))
    }
    return this.lockHolders(id).filter((pid) => pid !== process.pid).length === 0
  }

  /** 空闲自动让出（DSH_TUI_INK_IDLE_YIELD 秒）。 */
  async maybeIdleYield() {
    if (this.idleYieldSeconds <= 0) return
    if (!this.owner || this.agent === null || this.status === 'running') return
    if (this.pendingQueue.length > 0) return
    const text = this.editor !== null ? this.editor.getText() : this.input
    if (text !== '') return
    if (Date.now() - this.lastActivity < this.idleYieldSeconds * 1000) return
    const id = this.sessionId
    await this.resetAgent()
    this.owner = false
    if (id !== null) await this.startObserving(id)
    this.push('info', `空闲 ${this.idleYieldSeconds}s，已让出会话（其它窗口可写入；你输入时会自动接管）`)
    this.requestRender()
  }

  /** 打开会话选择器（全屏 modal，两个 Tab + 模糊搜索）。 */
  closePicker() {
    if (this.pickerTimer !== undefined && this.pickerTimer !== null) clearInterval(this.pickerTimer)
    this.pickerTimer = null
    this.picker = null
  }

  async openPicker() {
    this.picker = { tab: 'workspace', query: '', index: 0, items: [], loading: true, pageSize: 10 }
    if (this.pickerTimer !== undefined && this.pickerTimer !== null) clearInterval(this.pickerTimer)
    this.pickerTimer = setInterval(() => {
      void this.refreshPickerOwners()
    }, 2500)
    this.requestRender()
    const list = await this.listSessions()
    if (this.picker === null) return
    this.picker.lockPaths = new Map()
    try {
      for (const file of globSync(join(this.dshHome(), 'sessions', '*', '*', 'session.lock'))) {
        const id = file.split('/').slice(-2)[0]
        this.picker.lockPaths.set(id, file)
      }
    } catch {
      // 没有会话目录就没有占用信息
    }
    this.picker.items = list
      .map((record) => ({
        id: String(record.header.id),
        title: record.title ?? shortId(record.header.id),
        cwd: record.header.cwd ?? '',
        createdAt: record.header.createdAt ?? 0,
        updatedAt: record.updatedAt ?? record.header.createdAt ?? 0,
        live: record.live === true,
        running: record.running === true,
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt)
    this.picker.loading = false
    this.requestRender()
    void this.refreshPickerOwners()
  }

  /** 探测当前页会话的写锁占用者：本机 / App / 其它 TUI / 空闲。 */
  async refreshPickerOwners() {
    const picker = this.picker
    if (picker === null || picker.loading === true) return
    const items = this.pickerItems()
    const start = picker.renderStart ?? 0
    const visible = picker.renderVisible ?? 10
    const slice = items.slice(start, start + visible)
    const paths = slice.map((item) => picker.lockPaths?.get(item.id)).filter((path) => path !== undefined)
    const owners = new Map()
    if (paths.length > 0) {
      try {
        const output = await new Promise((resolve, reject) => {
          execFile('lsof', ['-F', 'pfn', '--', ...paths], { encoding: 'utf8' }, (error, stdout) => {
            if (error && stdout === '') reject(error)
            else resolve(stdout)
          })
        })
        let pid = null
        for (const line of String(output).split('\n')) {
          if (line.startsWith('p')) pid = Number.parseInt(line.slice(1), 10)
          else if (line.startsWith('n') && pid !== null) {
            const match = line.match(/(session-[^/]+)\/session\.lock$/)
            if (match !== null) owners.set(match[1], pid)
          }
        }
      } catch {
        // lsof 不可用时只显示空闲/运行状态
      }
    }
    const kinds = new Map()
    for (const pid of new Set(owners.values())) {
      if (pid === process.pid) continue
      try {
        const tty = await new Promise((resolve) => {
          execFile('ps', ['-o', 'tty=', '-p', String(pid)], { encoding: 'utf8' }, (error, stdout) => resolve(error ? '' : String(stdout).trim()))
        })
        kinds.set(pid, tty === '??' || tty === '?' || tty === '' ? 'app' : 'tui')
      } catch {
        kinds.set(pid, 'other')
      }
    }
    if (this.picker !== picker) return
    picker.owners = owners
    picker.ownerKinds = kinds
    this.requestRender()
  }

  /** 占用者标签（本机 / App / TUI / 空闲）。 */
  pickerOwnerLabel(item) {
    const picker = this.picker
    const pid = picker?.owners?.get(item.id)
    if (pid === undefined) return { text: '空闲', owner: false, pid: undefined }
    if (pid === process.pid) return { text: '本机', owner: true, pid }
    const kind = picker?.ownerKinds?.get(pid)
    return { text: kind === 'app' ? 'App' : 'TUI', owner: true, pid }
  }

  /** 选择器当前可见的条目（Tab 过滤 + 模糊搜索）。 */
  pickerItems() {
    const picker = this.picker
    const cwd = this.currentCwd()
    let items = picker.items.filter((item) => picker.tab === 'all' || item.cwd === cwd)
    const query = picker.query.trim().toLowerCase()
    if (query !== '') {
      items = items.filter(
        (item) => fuzzyMatch(query, item.title.toLowerCase()) || fuzzyMatch(query, item.cwd.toLowerCase()) || item.id.includes(query),
      )
    }
    return items
  }

  /** 画选择器：标题 / 两个 Tab / 搜索框 / 分隔线 / 列表 / 页脚。 */
  renderPicker(cols, rows) {
    const picker = this.picker
    const items = this.pickerItems()
    const maxIndex = Math.max(0, items.length - 1)
    picker.index = Math.min(Math.max(0, picker.index), maxIndex)
    const now = Date.now()
    const wide = cols >= 72
    const itemHeight = wide ? 1 : 2
    const chrome = 6
    const visible = Math.max(1, Math.floor((rows - chrome) / itemHeight))
    picker.pageSize = visible
    const pages = Math.max(1, Math.ceil(items.length / visible))
    const page = Math.min(Math.floor(picker.index / visible), pages - 1)
    const start = page * visible
    picker.renderStart = start
    picker.renderVisible = visible
    picker.itemHeight = itemHeight
    picker.tabSplitX = 2 + visibleWidth(' 本工作区 ') + 1
    const slice = items.slice(start, start + visible)

    const padRight = (text, width) => text + ' '.repeat(Math.max(0, width - visibleWidth(text)))
    const padLeft = (text, width) => ' '.repeat(Math.max(0, width - visibleWidth(text))) + text
    const tabs =
      (picker.tab === 'workspace' ? bold(cyan(' 本工作区 ')) : dim(' 本工作区 ')) +
      dim('│') +
      (picker.tab === 'all' ? bold(cyan(' 全部对话 ')) : dim(' 全部对话 '))

    const lines = []
    // 标题行：左边名字，右边页码
    const pageLabel = dim(`第 ${page + 1}/${pages} 页`)
    const titleLeft = ` ${bold('会话')} ${dim(`· ${items.length} 个 · 按更新时间 · 状态=占用者`)}`
    lines.push(truncateText(titleLeft + ' '.repeat(Math.max(1, cols - visibleWidth(titleLeft) - visibleWidth(pageLabel) - 1)) + pageLabel, cols))
    // Tab 行
    lines.push(truncateText(`  ${tabs}`, cols))
    // 搜索行
    const queryText = picker.query === '' ? dim('输入名称筛选') : picker.query
    lines.push(truncateText(` ${dim('⌕')} ${queryText}${dim('▌')}`, cols))
    // 分隔线
    lines.push(dim(` ${'─'.repeat(Math.max(1, cols - 2))}`))

    if (picker.loading) {
      lines.push(dim('  加载中…'))
      while (lines.length < rows - 1) lines.push('')
      lines.push(truncateText(` ${dim('Esc 取消')}`, cols))
      return { lines: lines.slice(0, rows), cursor: null }
    }
    if (items.length === 0) {
      lines.push(dim('  没有匹配的会话'))
      while (lines.length < rows - 1) lines.push('')
      lines.push(truncateText(` ${dim('输入名称筛选 · Esc 取消')}`, cols))
      return { lines: lines.slice(0, rows), cursor: null }
    }

    for (let i = 0; i < visible; i++) {
      const item = slice[i]
      if (item === undefined) {
        for (let k = 0; k < itemHeight; k++) lines.push('')
        continue
      }
      const selected = start + i === picker.index
      const number = String(start + i + 1).padStart(2, '0')
      const marker = selected ? cyan('❯') : ' '
      const time = relativeTime(item.updatedAt, now)
      const owner = this.pickerOwnerLabel(item)
      const ownerText = owner.text
      const status = item.running
        ? red(`${ownerText === '空闲' ? '运行中' : `${ownerText}▶`}`)
        : owner.owner
          ? owner.text === '本机'
            ? green(ownerText)
            : yellow(ownerText)
          : dim(ownerText)
      const dir = item.cwd.split('/').filter((part) => part !== '').pop() ?? ''
      if (wide) {
        const metaWidth = 2 + 12 + 2 + 6 + 2 + 11
        const titleWidth = Math.max(8, cols - 5 - metaWidth)
        const title = truncateText(item.title, titleWidth)
        const row =
          `${marker} ${dim(number)} ` +
          `${selected ? bold(padRight(title, titleWidth)) : padRight(title, titleWidth)}` +
          `  ${dim(padRight(truncateText(dir, 12), 12))}` +
          `  ${padRight(status, 6)}` +
          `  ${dim(padLeft(time, 11))}`
        lines.push(truncateText(row, cols))
      } else {
        const titleWidth = Math.max(8, cols - 5)
        lines.push(truncateText(`${marker} ${dim(number)} ${selected ? bold(truncateText(item.title, titleWidth)) : truncateText(item.title, titleWidth)}`, cols))
        const meta = `${truncateText(dir, 14)} · ${status} · ${time}`
        lines.push(truncateText(`      ${meta}`, cols))
      }
    }
    while (lines.length < rows - 1) lines.push('')
    const hinted = wide
      ? '数字直选 · ↑↓ 移动 · ⇥/←→ 切换 · Enter 打开 · ! 强占 · Esc 取消'
      : '数字直选 · ↑↓ 移动 · Enter 打开 · ! 强占'
    lines.push(truncateText(` ${dim(hinted)}`, cols))
    return { lines: lines.slice(0, rows), cursor: null }
  }

  /** 鼠标：picker 打开时点击某行直接打开，点 Tab 切换（手机端点按）。 */
  handleMouse(event) {
    if (process.env.DSH_TUI_INK_DEBUG === '1') {
      try {
        appendFileSync('/tmp/dsh-tui-ink-mouse.log', `${Date.now()} type=${event.type} x=${event.x} y=${event.y} picker=${this.picker !== null}\n`)
      } catch {
        // ignore
      }
    }
    const picker = this.picker
    if (picker === null) return undefined
    if (event.type === 'wheel') {
      const delta = event.wheelDelta ?? 0
      const items = this.pickerItems()
      picker.index = Math.min(Math.max(0, picker.index + (delta > 0 ? 1 : -1)), Math.max(0, items.length - 1))
      this.requestRender()
      return { handled: true, render: true }
    }
    if (event.type !== 'click' && event.type !== 'press') return undefined
    const items = this.pickerItems()
    if (items.length === 0) return undefined
    // 第二行是 Tab
    if (event.y === 1) {
      picker.tab = event.x < (picker.tabSplitX ?? 13) ? 'workspace' : 'all'
      picker.index = 0
      this.requestRender()
      return { handled: true, render: true }
    }
    // 列表从第 5 行开始（标题/Tab/搜索/分隔线）
    const row = event.y - 4
    if (row < 0) return undefined
    const index = (picker.renderStart ?? 0) + Math.floor(row / (picker.itemHeight ?? 1))
    if (index < 0 || index >= items.length) return undefined
    const item = items[index]
    this.closePicker()
    void this.resumeSession(item.id).catch((error) => {
      this.push('error', `恢复失败：${describeError(error)}`)
      this.requestRender()
    })
    return { handled: true, render: true }
  }

  /** 选择器的按键分发。 */
  handlePickerKey(data) {
    const picker = this.picker
    if (matchesKey(data, 'escape')) {
      this.closePicker()
      this.requestRender()
      return
    }
    if (matchesKey(data, 'tab') || matchesKey(data, 'shift+tab')) {
      picker.tab = picker.tab === 'workspace' ? 'all' : 'workspace'
      picker.index = 0
      this.requestRender()
      void this.refreshPickerOwners()
      return
    }
    if (picker.query === '' && matchesKey(data, 'left')) {
      picker.tab = picker.tab === 'workspace' ? 'all' : 'workspace'
      picker.index = 0
      this.requestRender()
      return
    }
    if (picker.query === '' && matchesKey(data, 'right')) {
      picker.tab = picker.tab === 'workspace' ? 'all' : 'workspace'
      picker.index = 0
      this.requestRender()
      return
    }
    const items = this.pickerItems()
    if (matchesKey(data, 'up')) {
      picker.index = Math.max(0, picker.index - 1)
      this.requestRender()
      return
    }
    if (matchesKey(data, 'down')) {
      picker.index = Math.min(Math.max(0, items.length - 1), picker.index + 1)
      this.requestRender()
      return
    }
    if (matchesKey(data, 'pageup')) {
      picker.index = Math.max(0, picker.index - picker.pageSize)
      this.requestRender()
      return
    }
    if (matchesKey(data, 'pagedown')) {
      picker.index = Math.min(Math.max(0, items.length - 1), picker.index + picker.pageSize)
      this.requestRender()
      return
    }
    if (matchesKey(data, 'backspace')) {
      picker.query = picker.query.slice(0, -1)
      picker.index = 0
      this.requestRender()
      return
    }
    if (matchesKey(data, 'enter')) {
      const item = items[picker.index]
      this.closePicker()
      if (item !== undefined) {
        void this.resumeSession(item.id).catch((error) => {
          this.push('error', `恢复失败：${describeError(error)}`)
          this.requestRender()
        })
      }
      return
    }
    // ! 强占：搜索框为空时，对高亮行执行 takeover
    if (picker.query === '' && data === '!') {
      const item = items[picker.index]
      if (item !== undefined) {
        this.closePicker()
        void this.takeoverSession(item.id)
      }
      return
    }
    // 数字直选：搜索框为空时，1-9 直接打开对应行
    if (picker.query === '' && /^[1-9]$/.test(data)) {
      const item = items[Number(data) - 1]
      this.closePicker()
      if (item !== undefined) {
        void this.resumeSession(item.id).catch((error) => {
          this.push('error', `恢复失败：${describeError(error)}`)
          this.requestRender()
        })
      }
      return
    }
    // 其余可见字符进搜索框
    if (!data.startsWith('\u001b')) {
      picker.query += data.replace(/[\r\n]+/g, ' ')
      picker.index = 0
      this.requestRender()
    }
  }

  /** 强占会话：结束占用进程（必要时）后恢复。 */
  async takeoverSession(id) {
    try {
      await this.resumeSession(id, { force: true })
    } catch (error) {
      this.push('error', `强占失败：${describeError(error)}`)
    }
  }

  /** 让出当前会话：释放写句柄（锁），然后以只读观察者身份继续留在会话里。 */
  async yieldSession(reason) {
    if (this.agent === null) return false
    const id = this.sessionId
    await this.resetAgent()
    this.owner = false
    if (id !== null) await this.startObserving(id)
    if (reason !== undefined) this.push('info', reason)
    this.requestRender()
    return true
  }

  /** 以只读方式跟随会话日志（读句柄不占锁）。 */
  async startObserving(id) {
    this.stopObserving()
    this.observing = true
    this.owner = false
    this.sessionId = id
    const persistence = this.ctx.get('sessionPersistence')
    if (typeof persistence?.open !== 'function') return
    try {
      this.readHandle = await persistence.open(id, 'read')
    } catch {
      this.readHandle = null
      return
    }
    this.readCursor = 0
    this.observeTimer = setInterval(() => {
      void this.pollObserved()
    }, 700)
  }

  stopObserving() {
    if (this.observeTimer !== null) clearInterval(this.observeTimer)
    this.observeTimer = null
    const handle = this.readHandle
    this.readHandle = null
    void handle?.close?.().catch?.(() => {})
    this.observing = false
  }

  /** 增量读取别的进程写进来的事件（只用于观测，不写）。 */
  async pollObserved() {
    const handle = this.readHandle
    if (handle === null) return
    try {
      const result = await handle.read(this.readCursor, 200)
      const events = result?.events ?? []
      if (events.length === 0) return
      for (const event of events) {
        this.replayEvent(event)
        if (typeof event.seq === 'number') this.readCursor = Math.max(this.readCursor, event.seq + 1)
      }
      this.requestRender()
    } catch {
      // 读失败就等下一轮
    }
  }

  /** 请求接管：写 request 文件 + 轮询 resume，直到拿到写锁。 */
  requestTakeover() {
    if (this.takeoverTimer !== null || this.sessionId === null) return
    const id = this.sessionId
    const request = requestPath(this.dshHome(), id)
    writeJson(request, { from: 'ui', pid: process.pid, at: Date.now() })
    const ack = ackPath(this.dshHome(), id)
    removeFile(ack)
    let warned = false
    this.takeoverTimer = setInterval(() => {
      void (async () => {
        try {
          const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.()
          const handle = await this.ctx.agents.resume({
            resumeSessionId: id,
            agentOptions: selection ? { ...selection } : undefined,
          })
          clearInterval(this.takeoverTimer)
          this.takeoverTimer = null
          removeFile(request)
          removeFile(ack)
          this.stopObserving()
          this.handle = handle
          this.agent = handle.agent
          this.session = this.agent.session
          this.owner = true
          this.push('info', '已接管会话，开始发送排队消息')
          this.flushQueue()
          this.requestRender()
        } catch (error) {
          if (/already owned by an active write handle/.test(describeError(error))) {
            const ackState = readJson(ack)
            if (warned === false && ackState?.status === 'needs-ui') {
              warned = true
              this.push('info', '对方不会自动让出：在 App 里切走该会话（或关闭 App）后会自动接管')
              this.requestRender()
            }
            return
          }
          clearInterval(this.takeoverTimer)
          this.takeoverTimer = null
          removeFile(request)
          this.push('error', `接管失败：${describeError(error)}`)
          this.requestRender()
        }
      })()
    }, 600)
  }

  /** 接管成功后把排队消息按顺序发出去。 */
  flushQueue() {
    const queued = this.pendingQueue.splice(0)
    for (const text of queued) void this.submit(text)
  }

  /** 退出/让出时清掉交接痕迹。 */
  clearHandoff() {
    if (this.sessionId !== null) {
      const home = this.dshHome()
      removeFile(requestPath(home, this.sessionId))
      removeFile(ackPath(home, this.sessionId))
    }
  }

  /** 刷新可被 `/` 调用的技能（用户可调用；带 3 秒缓存）。 */
  async refreshSkills(force = false) {
    const now = Date.now()
    if (!force && now - this.skillsAt < 3000) return this.skills
    this.skillsAt = now
    const service = this.ctx.get('skills')
    if (typeof service?.list !== 'function') return this.skills
    try {
      const list = await service.list({ scope: this.agent ?? undefined, cwd: this.currentCwd() })
      this.skills = list
        .filter((skill) => skill?.invocation?.userInvocable === true)
        .map((skill) => ({ name: skill.name, description: skill.description }))
    } catch {
      // 列不出技能时退回只用命令
    }
    return this.skills
  }

  /** `/` 补全用的命令表：本地命令 + 宿主注册的命令（需要 live agent）+ 用户可调用技能。 */
  autocompleteCommands() {
    const commands = LOCAL_COMMANDS.map((command) => ({ name: command.name, description: command.description }))
    const seen = new Set(commands.map((command) => command.name))
    const registry = this.ctx.get('commands')
    const agent = this.agent
    if (agent !== undefined && agent !== null && typeof registry?.list === 'function') {
      try {
        for (const descriptor of registry.list(agent)) {
          if (descriptor?.name === undefined || seen.has(descriptor.name)) continue
          seen.add(descriptor.name)
          commands.push({ name: descriptor.name, description: descriptor.description })
        }
      } catch {
        // 宿主命令列表拿不到时只用本地命令
      }
    }
    // 技能放在最后：同名时以命令为准
    for (const skill of this.skills) {
      if (skill.name === undefined || seen.has(skill.name)) continue
      seen.add(skill.name)
      commands.push({ name: skill.name, description: skill.description })
    }
    return commands
  }

  /** 是否是 TUI 自己处理的本地命令。 */
  isLocalCommand(name) {
    return name === 'whale' || LOCAL_COMMANDS.some((command) => command.name === name)
  }

  /** pi-tui 宿主创建好 Editor 后接进来：文本编辑交给它，全局键仍归我们。 */
  attachEditor(editor) {
    this.editor = editor
    editor.onSubmit = (text) => {
      void this.submit(text)
    }
    editor.onChange = () => this.requestRender()
  }

  ensureParser() {
    if (this.inputParser === null) {
      this.inputParser = new KeyParser({
        onKey: (key) => this.handleKey(key),
        onDevice: (params) => this.onDeviceReport(params),
      })
    }
    return this.inputParser
  }

  /**
   * pi-tui 输入监听的第一道关：返回 true 表示"我们处理并吞掉"，
   * false 表示交给 pi-tui 派发给获得焦点的 Editor（它会过滤键的 release 事件，
   * 否则 Ghostty 这类开了事件类型的终端会把一次按键投递两遍 —— 表现为 "aa"）。
   */
  handleGlobalInput(data) {
    // 鼠标序列交给 pi-tui 解析（再由适配器派发到 handleMouse）
    if (/^\x1b\[<\d+;\d+;\d+[Mm]$/.test(data)) return false
    if (this.picker !== null) {
      this.handlePickerKey(data)
      return true
    }
    if (process.env.DSH_TUI_INK_DEBUG === '1') {
      try {
        appendFileSync('/tmp/dsh-tui-ink-raw.log', `${Date.now()} ${JSON.stringify(data)}\n`)
      } catch {
        // 调试日志不影响输入
      }
    }
    if (this.modal !== null) {
      this.ensureParser().feedString(data)
      return true
    }
    if (isKeyRelease(data)) return true
    if (matchesKey(data, 'ctrl+c')) {
      this.handleCtrl('c')
      return true
    }
    if (matchesKey(data, 'ctrl+a')) {
      this.copyAllInput()
      return true
    }
    if (matchesKey(data, 'escape')) {
      // 补全列表打开时让 Editor 自己处理 Esc（只关列表）
      if (this.editor?.isShowingAutocomplete?.() === true) return false
      // 正在上翻历史时，Esc 先回到底部
      if (this.scroll > 0) {
        this.scroll = 0
        this.requestRender()
        return true
      }
      this.handleEscape()
      return true
    }
    return false
  }

  /** 兜底入口（legacy 或测试用）。 */
  feedInput(data) {
    if (!this.handleGlobalInput(data) && this.editor !== null) {
      this.editor.handleInput(data)
      this.requestRender()
    }
  }

  /**
   * 渲染 Editor：拆出正文行和补全列表行（列表由 Editor 画在边框下方，
   * 我们把它提上去放到卡片上方）。
   */
  editorRender(cols) {
    if (this.editor === null) return { content: [], autocomplete: [] }
    const contentWidth = this.composerStyle === 'card' ? cols - 5 : cols - 1
    // 前两格留给 "❯ " / "  "
    const inner = Math.max(8, contentWidth - 2)
    this.editor.focused = this.modal === null
    const lines = this.editor.render(inner)
    const visible = Math.max(1, this.editor.renderedVisibleLineCount ?? 1)
    const autoHeight = Math.max(0, this.editor.renderedAutocompleteHeight ?? 0)
    const content = lines.slice(1, 1 + visible)
    const autocomplete = autoHeight > 0 ? lines.slice(2 + visible, 2 + visible + autoHeight) : []
    return {
      content: content.map((line, index) => `${index === 0 ? cyan('❯') : ' '} ${line}`),
      autocomplete,
    }
  }

  /** 补全列表的一行：和卡片同样左缩进一格，右侧补满。 */
  autoRow(line, cols) {
    const width = Math.max(4, cols - 2)
    const text = truncateAnsi(line, width)
    return ` ${text}${' '.repeat(Math.max(0, width - visibleWidth(text)))}`
  }

  /** 复制整个输入框内容（Editor 没有选区能力，Cmd+A 的过渡方案）。 */
  copyAllInput() {
    const text = this.editor !== null ? (this.editor.getExpandedText?.() ?? this.editor.getText()) : this.input
    if (text === '') return
    this.writeClipboard(text)
    this.push('info', `已复制输入框内容 ${text.length} 个字符`)
    this.requestRender()
  }

  /** 选中整个输入框（行首交给 Home）。 */
  selectAll() {
    this.selection = { anchor: 0 }
    this.cursor = this.input.length
    this.requestRender()
  }

  /** 当前选区（字符下标区间），没有选区时返回 null。 */
  selectionRange() {
    if (this.selection === null) return null
    const from = Math.min(this.selection.anchor, this.cursor)
    const to = Math.max(this.selection.anchor, this.cursor)
    return to > from ? { from, to } : null
  }

  clearSelection() {
    this.selection = null
  }

  /** 删除选区内容；返回是否真的删了。 */
  deleteSelection() {
    const range = this.selectionRange()
    if (range === null) return false
    this.input = this.input.slice(0, range.from) + this.input.slice(range.to)
    this.cursor = range.from
    this.selection = null
    this.requestRender()
    return true
  }

  /** 复制到剪贴板：OSC 52 + macOS 的 pbcopy 兜底。 */
  /** 写系统剪贴板：OSC 52 + macOS pbcopy 兜底。 */
  writeClipboard(text) {
    if (text === '') return
    const base64 = Buffer.from(text, 'utf8').toString('base64')
    if (typeof this.host?.write === 'function') this.host.write(`\x1b]52;c;${base64}\x07`)
    else this.term.write(`\x1b]52;c;${base64}\x07`)
    if (process.platform === 'darwin') {
      try {
        const child = spawn('pbcopy', [], { stdio: ['pipe', 'ignore', 'ignore'] })
        child.on('error', () => {})
        child.stdin.end(text)
      } catch {
        // 没有 pbcopy 就只靠 OSC 52
      }
    }
  }

  copySelection() {
    const range = this.selectionRange()
    if (range === null) return false
    const text = this.input.slice(range.from, range.to)
    this.selection = null
    this.writeClipboard(text)
    this.push('info', `已复制 ${text.length} 个字符`)
    this.requestRender()
    return true
  }

  /** 给一段文本按单元格区间加反显（用于选区）。 */
  highlightCells(text, from, to) {
    if (to <= from) return text
    let out = ''
    let cells = 0
    let reversed = false
    for (const ch of text) {
      const width = charWidth(ch.codePointAt(0))
      const start = cells
      const end = cells + width
      const on = start < to && end > from
      if (on !== reversed) {
        out += on ? '\x1b[7m' : '\x1b[0m'
        reversed = on
      }
      out += ch
      cells = end
    }
    return reversed ? `${out}\x1b[0m` : out
  }

  insertText(text) {
    if (text === '') return
    this.deleteSelection()
    this.input = this.input.slice(0, this.cursor) + text + this.input.slice(this.cursor)
    this.cursor += text.length
    this.requestRender()
  }

  /** 光标所在行号（0 起）。 */
  cursorLine() {
    return this.input.slice(0, this.cursor).split('\n').length - 1
  }

  /** 光标所在行的起始偏移。 */
  cursorLineStart() {
    return this.input.lastIndexOf('\n', Math.max(0, this.cursor - 1)) + 1
  }

  /** 左右移动；shift 时从当前锚点扩选。 */
  moveCursor(delta, shift) {
    const target = Math.max(0, Math.min(this.input.length, this.cursor + delta))
    if (shift) {
      if (this.selection === null) this.selection = { anchor: this.cursor }
      this.cursor = target
    } else {
      this.selection = null
      this.cursor = target
    }
    this.requestRender()
  }

  /** 上下移动：保持列位置，越界时停在该行末尾。 */
  moveCursorLine(delta) {
    const lines = this.input.split('\n')
    const line = this.cursorLine()
    const target = Math.max(0, Math.min(lines.length - 1, line + delta))
    if (target === line) return
    let offset = 0
    for (let i = 0; i < target; i++) offset += lines[i].length + 1
    const column = this.cursor - this.cursorLineStart()
    this.cursor = offset + Math.min(column, lines[target].length)
    this.requestRender()
  }

  handleKey(key) {
    // DSH_TUI_INK_DEBUG=1 时把按键类型写进日志，用来确认终端到底送了什么过来
    if (process.env.DSH_TUI_INK_DEBUG === '1') {
      try {
        appendFileSync('/tmp/dsh-tui-ink-keys.log', `${Date.now()} ${key.type}${key.name === undefined ? '' : `:${key.name}`}\n`)
      } catch {
        // 日志写不进去不影响输入
      }
    }
    if (this.modal !== null) {
      this.handleModalKey(key)
      return
    }
    switch (key.type) {
      case 'text':
        this.insertText(key.text)
        return
      case 'selectAll':
        this.selectAll()
        return
      case 'copy':
        if (this.selectionRange() !== null) this.copySelection()
        return
      case 'paste': {
        // 终端用 bracketed paste 包住整段内容：换行原样进输入框，不再触发发送
        const text = key.text.replace(/\r\n?/g, '\n').replace(/\n$/, '')
        this.insertText(text)
        return
      }
      case 'newline':
        this.insertText('\n')
        return
      case 'enter':
        void this.submit()
        return
      case 'backspace':
        if (this.deleteSelection()) return
        if (this.cursor > 0) {
          this.input = this.input.slice(0, this.cursor - 1) + this.input.slice(this.cursor)
          this.cursor -= 1
        }
        this.requestRender()
        return
      case 'delete':
        if (this.deleteSelection()) return
        this.input = this.input.slice(0, this.cursor) + this.input.slice(this.cursor + 1)
        this.requestRender()
        return
      case 'left':
        this.moveCursor(-1, key.shift === true)
        return
      case 'right':
        this.moveCursor(1, key.shift === true)
        return
      case 'home':
        this.clearSelection()
        this.cursor = this.cursorLineStart()
        this.requestRender()
        return
      case 'end': {
        this.clearSelection()
        const next = this.input.indexOf('\n', this.cursor)
        this.cursor = next < 0 ? this.input.length : next
        this.requestRender()
        return
      }
      case 'up':
        this.clearSelection()
        if (this.input.includes('\n')) {
          this.moveCursorLine(-1)
          return
        }
        this.scroll += 1
        this.requestRender()
        return
      case 'down':
        this.clearSelection()
        if (this.input.includes('\n')) {
          this.moveCursorLine(1)
          return
        }
        this.scroll = Math.max(0, this.scroll - 1)
        this.requestRender()
        return
      case 'pageup':
        this.scroll += 10
        this.requestRender()
        return
      case 'pagedown':
        this.scroll = Math.max(0, this.scroll - 10)
        this.requestRender()
        return
      case 'escape':
        this.handleEscape()
        return
      case 'ctrl':
        this.handleCtrl(key.name)
        return
      default:
        return
    }
  }

  /**
   * 识别并处理视口滚动键（PgUp/PgDn、Alt+方向、鼠标滚轮）。
   * pi-tui 的 alt-screen 在构造时就注册了自己的视口监听，会先吞掉这些键；
   * 所以在宿主里要在终端层先截获，再决定是否往下传。
   */
  handleViewportInput(data) {
    const wheel = /^\x1b\[<(\d+);\d+;\d+[Mm]$/.exec(data)
    if (this.picker !== null && wheel !== null) {
      const button = Number(wheel[1])
      const items = this.pickerItems()
      // 只有滚轮（64/65）归我们；其它鼠标事件（点击）放行给 pi-tui 派发
      if (button === 64 || button === 65) {
        if (button === 64) this.picker.index = Math.max(0, this.picker.index - 1)
        else this.picker.index = Math.min(Math.max(0, items.length - 1), this.picker.index + 1)
        this.requestRender()
        return true
      }
      return false
    }
    if (wheel !== null) {
      const button = Number(wheel[1])
      if (button === 64) {
        this.scrollBy(3)
        return true
      }
      if (button === 65) {
        this.scrollBy(-3)
        return true
      }
      return false
    }
    if (matchesKey(data, 'pageup')) {
      this.scrollBy(this.pageSize())
      return true
    }
    if (matchesKey(data, 'pagedown')) {
      this.scrollBy(-this.pageSize())
      return true
    }
    if (matchesKey(data, 'alt+up')) {
      this.scrollBy(1)
      return true
    }
    if (matchesKey(data, 'alt+down')) {
      this.scrollBy(-1)
      return true
    }
    return false
  }

  /** 一页 = 当前正文高度 - 1。 */
  pageSize() {
    return Math.max(1, (this.lastBodyRows ?? 10) - 1)
  }

  /** 上下滚动转录（正数=往上看）。 */
  scrollBy(delta) {
    this.scroll = Math.max(0, this.scroll + delta)
    if (process.env.DSH_TUI_INK_DEBUG === '1') {
      try {
        appendFileSync('/tmp/dsh-tui-ink-scroll.log', `${Date.now()} delta=${delta} scroll=${this.scroll} body=${this.lastBodyRows}\n`)
      } catch {
        // 调试日志不影响滚动
      }
    }
    this.requestRender()
  }

  /** Esc：先收选区/动画，再清空输入。 */
  handleEscape() {
    if (this.selectionRange() !== null) {
      this.clearSelection()
      this.requestRender()
      return
    }
    if (this.whale.active) {
      this.whale.stop()
      this.whaleSplash = false
      this.requestRender()
      return
    }
    this.input = ''
    this.cursor = 0
    if (this.editor !== null) this.editor.setText('')
    this.requestRender()
  }

  handleCtrl(name) {
    if (name === 'c') {
      if (this.selectionRange() !== null) {
        this.copySelection()
        return
      }
      if (this.status === 'running') {
        this.agent?.cancel?.({ kind: 'user' })
        this.push('info', '⏹ 已发出取消')
        this.requestRender()
        return
      }
      if (this.input !== '' || (this.editor !== null && this.editor.getText() !== '')) {
        this.input = ''
        this.cursor = 0
        if (this.editor !== null) this.editor.setText('')
        this.requestRender()
        return
      }
      void this.quit(0)
      return
    }
    if (name === 'd') {
      void this.quit(0)
      return
    }
    if (name === 'a') {
      if (this.editor !== null) this.copyAllInput()
      else this.selectAll()
      return
    } else if (name === 'e') {
      this.cursor = this.input.length
    } else if (name === 'u') {
      this.input = this.input.slice(this.cursor)
      this.cursor = 0
    } else if (name === 'k') {
      this.input = this.input.slice(0, this.cursor)
    } else if (name === 'w') {
      const head = this.input.slice(0, this.cursor).replace(/\S+\s*$/, '')
      this.input = head + this.input.slice(this.cursor)
      this.cursor = head.length
    }
    this.requestRender()
  }

  handleModalKey(key) {
    const modal = this.modal
    if (modal.type === 'approval') {
      if (key.type === 'text' && key.text.toLowerCase() === 'y') {
        modal.finish('allowed-once')
        return
      }
      if (key.type === 'text' && key.text.toLowerCase() === 'n') {
        modal.finish('rejected')
        return
      }
      if (key.type === 'enter' || key.type === 'escape' || (key.type === 'ctrl' && key.name === 'c')) {
        modal.finish('rejected')
      }
      return
    }
    // question
    if (key.type === 'text') {
      modal.typed += key.text
    } else if (key.type === 'backspace') {
      modal.typed = modal.typed.slice(0, -1)
    } else if (key.type === 'enter') {
      this.answerQuestion(modal)
      return
    } else if (key.type === 'escape') {
      modal.finish(declineAll(modal.request.questions))
      return
    } else if (key.type === 'ctrl' && key.name === 'c') {
      modal.finish(declineAll(modal.request.questions))
      return
    }
    this.requestRender()
  }

  answerQuestion(modal) {
    const questions = modal.request.questions ?? []
    const question = questions[modal.index]
    if (question === undefined) {
      modal.finish({ answers: [] })
      return
    }
    const typed = modal.typed.trim()
    const answers = []
    const options = question.options ?? []
    if (typed === '') {
      answers.push({ id: question.id, selected: [], custom: '（跳过）' })
    } else {
      const picked = typed
        .split(/[\s,，]+/)
        .map((part) => Number.parseInt(part, 10))
        .filter((n) => Number.isInteger(n) && n >= 1 && n <= options.length)
      if (picked.length > 0) {
        answers.push({ id: question.id, selected: picked.map((n) => options[n - 1].label) })
      } else {
        answers.push({ id: question.id, selected: [], custom: typed })
      }
    }
    // 剩下的问题统一跳过，避免把整轮卡在这里
    for (let i = modal.index + 1; i < questions.length; i++) {
      answers.push({ id: questions[i].id, selected: [], custom: '（跳过）' })
    }
    modal.finish({ answers })
  }

  // ── 渲染 ────────────────────────────────────────────────────────────────

  requestRender() {
    if (this.frameTimer !== null || this.quitting) return
    this.frameTimer = setTimeout(() => {
      this.frameTimer = null
      try {
        this.paint()
      } catch (error) {
        // 渲染崩了就先把终端还回去再报错，否则用户会留在 raw mode 里
        this.quitting = true
        this.term.stop()
        process.stderr.write(`[dsh-tui-ink] 渲染失败：${error?.stack ?? error}\n`)
        this.ctx.get('appExit')?.(1)
      }
    }, 24)
  }

  push(kind, text, options = {}) {
    this.entries.push({ kind, text, ...options })
    this.trimEntries()
  }

  trimEntries() {
    if (this.entries.length > MAX_ENTRIES) this.entries.splice(0, this.entries.length - MAX_ENTRIES)
  }

  /**
   * 组装一帧（纯函数式：只依赖当前状态与尺寸），供两种宿主共用。
   * @param cols - 终端列数。
   * @param rows - 终端行数。
   * @returns lines（每行文本）与光标位置（0 起，modal 打开时为 null）。
   */
  renderFrame(cols, rows) {
    if (this.picker !== null) return this.renderPicker(cols, rows)
    const modalLines = this.modal === null ? [] : this.modalText()
    const card = this.composerStyle === 'card'
    const editorView = this.modal === null && this.editor !== null ? this.editorRender(cols) : null
    const inputBlock =
      this.modal === null
        ? editorView !== null
          ? { rows: editorView.content, cursorRow: 0, cursorCol: 0 }
          : this.composeInput(cols)
        : null
    const autoRows = editorView?.autocomplete ?? []
    const cardHeight = this.modal === null ? inputBlock.rows.length + autoRows.length : modalLines.length
    // 卡片：头 1 + 状态 1 + 上框 1 + 输入 N + 下框 1 + 页脚 1；朴素版少两条框
    const bodyRows = Math.max(1, rows - cardHeight - (card ? 5 : 3))
    this.lastBodyRows = bodyRows
    const body = this.bodyLines(cols)
    const maxScroll = Math.max(0, body.length - bodyRows)
    this.scroll = Math.min(Math.max(this.scroll, 0), maxScroll)
    const end = body.length - this.scroll
    const window = body.slice(Math.max(0, end - bodyRows), end)
    while (window.length < bodyRows) window.unshift('')
    this.paintWhale(window, bodyRows, cols)

    const lines = [truncateText(this.headerText(), cols), ...window, this.statusLine(cols)]
    for (const row of autoRows) lines.push(this.autoRow(row, cols))
    if (card) {
      lines.push(this.cardBorder(cols, '╭', '╮'))
      if (this.modal === null) {
        for (const row of inputBlock.rows) lines.push(this.cardRow(row, cols))
      } else {
        for (const line of modalLines) lines.push(this.cardRow(line, cols))
      }
      lines.push(this.cardBorder(cols, '╰', '╯'))
    } else if (this.modal === null) {
      for (const row of inputBlock.rows) lines.push(` ${row}`)
    } else {
      lines.push(...modalLines)
    }
    lines.push(truncateText(this.footerText(cols), cols))

    const clipped = lines.slice(0, rows)
    // 行首 " │ ❯ " 是 5 格 / " ❯ " 是 3 格；行索引 = 上方固定行 + 输入框内行号
    const cursor =
      this.modal === null && this.editor === null
        ? {
            row: (card ? 3 : 2) + bodyRows + inputBlock.cursorRow,
            col: (card ? 5 : 3) + inputBlock.cursorCol,
          }
        : null
    return { lines: clipped, cursor }
  }

  paint() {
    if (this.quitting) return
    if (this.host !== null && this.host.kind === 'pi') {
      this.host.requestRender()
      return
    }
    const { cols, rows } = this.term.size()
    const { lines, cursor } = this.renderFrame(cols, rows)
    this.lastLines = lines
    let frame = '\x1b[?2026h'
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i]
      frame += `\x1b[${i + 1};1H${line}`
      // 写满整行时再发 EL 会吃掉最后一格（光标停在待换行位）
      if (visibleWidth(line) < cols) frame += '\x1b[K'
    }
    frame += `\x1b[${lines.length + 1};1H\x1b[J\x1b[?2026l`
    if (cursor !== null) {
      frame += `\x1b[${cursor.row + 1};${Math.min(cursor.col + 1, cols)}H${SHOW_CURSOR}`
    } else {
      frame += HIDE_CURSOR
    }
    this.term.write(frame)
  }

  headerText() {
    const detail = this.statusDetail === '' ? '工作中' : this.statusDetail
    const status =
      this.status === 'running'
        ? yellow(`${SPINNER[this.spinnerFrame % SPINNER.length]} ${detail}`)
        : dim('就绪')
    const label = this.modelLabel === '' ? dim('未选模型') : this.modelLabel
    return ` ${cyan('dsh-tui-ink')} ${dim('·')} ${label} ${dim('·')} ${status}`
  }

  footerText(cols) {
    const hints =
      this.modal === null
        ? this.selectionRange() !== null
          ? 'Ctrl+C 复制 · Shift+←/→ 扩选 · Esc 取消'
          : this.scroll > 0
            ? `已上翻 ${this.scroll} 行 · PgDn/Esc 回到底部`
            : 'Enter 发送 · ⇧Enter 换行 · Ctrl+A 全选 · /help'
        : this.modal.type === 'approval'
          ? 'y 允许 · n 拒绝 · Esc 取消'
          : '输入序号回车 · Esc 跳过'
    return ` ${dim(hints)}`
  }

  /**
   * 输入区：按换行拆成多行，最多显示 8 行，跟随光标滚动。
   * @returns rows（每行内容）、光标在可视窗口中的行与列。
   */
  composeInput(cols) {
    const avail = Math.max(8, cols - 10)
    const lines = this.input.split('\n')
    const maxRows = Math.max(1, Math.min(8, lines.length))
    const before = this.input.slice(0, this.cursor)
    const cursorLine = before.split('\n').length - 1
    const column = before.length - (before.lastIndexOf('\n') + 1)
    // 光标列按“单元格”算（中文算 2 格），而不是字符个数
    const cursorCells = textWidth(lines[cursorLine]?.slice(0, column) ?? '')
    const range = this.selectionRange()
    const lineOffsets = []
    let consumed = 0
    for (const line of lines) {
      lineOffsets.push(consumed)
      consumed += line.length + 1
    }
    let start = Math.max(0, cursorLine - (maxRows - 1))
    if (start > lines.length - maxRows) start = Math.max(0, lines.length - maxRows)

    const rows = []
    let cursorCol = 0
    for (let i = 0; i < maxRows; i++) {
      const index = start + i
      const raw = lines[index] ?? ''
      const lineCells = textWidth(raw)
      const cursorHere = index === cursorLine
      // 水平窗口：普通行显示尾部；光标行让光标保持可见
      let offset = lineCells > avail ? lineCells - avail : 0
      if (cursorHere && lineCells > avail) {
        offset = Math.max(0, Math.min(Math.max(0, cursorCells - Math.floor(avail / 2)), lineCells - avail))
      }
      const lead = offset > 0 ? '…' : ''
      const reserved = (lead === '' ? 0 : 1) + (offset + avail < lineCells ? 1 : 0)
      let shown = lead + sliceCells(raw, offset, Math.max(1, avail - reserved))
      if (offset + avail < lineCells) shown += '…'
      if (range !== null) {
        const lineStart = lineOffsets[index]
        const fromChar = Math.max(range.from, lineStart) - lineStart
        const toChar = Math.min(range.to, lineStart + raw.length) - lineStart
        if (toChar > fromChar) {
          const fromCell = textWidth(raw.slice(0, fromChar))
          const toCell = textWidth(raw.slice(0, toChar))
          const leadCells = lead === '' ? 0 : 1
          const total = textWidth(shown)
          const visFrom = Math.max(0, Math.min(total, leadCells + (fromCell - offset)))
          const visTo = Math.max(0, Math.min(total, leadCells + (toCell - offset)))
          if (visTo > visFrom) shown = this.highlightCells(shown, visFrom, visTo)
        }
      }
      rows.push(`${index === 0 ? cyan('❯') : ' '} ${shown}`)
      if (cursorHere) {
        cursorCol = Math.max(0, Math.min(avail, (lead === '' ? 0 : 1) + Math.max(0, cursorCells - offset)))
      }
    }
    return { rows, cursorRow: Math.min(cursorLine - start, maxRows - 1), cursorCol }
  }

  /** 卡片上下边框：左侧留一格，和正文的缩进对齐。 */
  cardBorder(cols, left, right) {
    const width = Math.max(6, cols - 1)
    return ` ${dim(`${left}${'─'.repeat(width - 2)}${right}`)}`
  }

  /** 卡片内的一行：左右各留一格内边距，右侧补齐到边框。 */
  cardRow(content, cols) {
    const width = Math.max(8, cols - 1)
    const inner = width - 4
    const clipped = truncateAnsi(content, inner)
    const pad = ' '.repeat(Math.max(0, inner - visibleWidth(clipped)))
    return ` ${dim('│')} ${clipped}${pad} ${dim('│')}`
  }

  modalText() {
    const modal = this.modal
    if (modal.type === 'approval') {
      const request = modal.request
      const reason = request.displayReason?.zh ?? request.displayReason?.en ?? request.reason
      const head = ` ${yellow('工具需要批准')} ${bold(request.toolName)}${request.callId ? dim(` · ${request.callId}`) : ''}`
      const detail = reason ? ` ${dim(String(reason).slice(0, 120))}` : ''
      return [truncateText(head, 200), truncateText(detail || ' ', 200)]
    }
    const questions = modal.request.questions ?? []
    const question = questions[modal.index]
    if (question === undefined) return [' ']
    const head = ` ${magenta('提问')} ${bold(question.header ?? question.question)}`
    const options = (question.options ?? []).map((option, i) => `${i + 1}. ${option.label}`).join('  ')
    const typed = modal.typed === '' ? dim('（输入序号或自定义回答）') : modal.typed
    const lines = [truncateText(head, 200), truncateText(` ${question.question}`, 200)]
    if (options !== '') lines.push(truncateText(` ${options}`, 200))
    lines.push(truncateText(` › ${typed}`, 200))
    return lines
  }

  /**
   * 处理终端的设备属性回报：
   *   CSI 6 ; h ; w t —— 字符格的像素尺寸（16t，最准）
   *   CSI 4 ; h ; w t —— 窗口文本区的像素尺寸（14t，再除以行/列数）
   * @param params - 分号分隔的参数串。
   */
  onDeviceReport(params) {
    if (this.aspectLocked) return
    const parts = String(params).split(';').map((part) => Number.parseInt(part, 10))
    if (parts.length < 3) return
    const [kind, height, width] = parts
    if (!Number.isFinite(height) || !Number.isFinite(width) || height <= 0 || width <= 0) return
    let aspect
    if (kind === 6) {
      aspect = height / width
    } else if (kind === 4) {
      const { cols, rows } = this.term.size()
      aspect = (height * cols) / (width * rows)
    } else {
      return
    }
    if (!Number.isFinite(aspect) || aspect < 1.2 || aspect > 4) return
    this.cellAspect = Math.round(aspect * 100) / 100
    this.aspectSource = 'auto'
    this.whale.cache = { index: -1, cols: 0, rows: 0, lines: [] }
    // 尺寸一变，正在播的帧会跳一下；从头再播一次就看不出来
    if (this.whale.active) this.whale.play()
    this.requestRender()
  }

  /** 把当前帧按可用空间等比缩放后贴到空白行上：有内容的地方不覆盖，效果是背景水印。 */
  paintWhale(window, bodyRows, cols) {
    if (!this.whale.active) return
    const size = fitWhale(cols, bodyRows, this.cellAspect)
    if (size === null) return
    const art = this.whale.lines(size.cols, size.rows, this.whaleFill)
    if (art === null) return
    const top = Math.max(0, Math.floor((bodyRows - size.rows) / 2))
    const left = Math.max(0, Math.floor((cols - size.cols) / 2))
    for (let i = 0; i < art.length; i++) {
      const row = top + i
      if (row < 0 || row >= bodyRows) continue
      if (window[row] !== '' && !this.whaleSplash) continue
      window[row] = ' '.repeat(left) + dim(art[i])
    }
  }

  /** 渲染（并缓存）一条 assistant 消息的 Markdown：流式时每帧文本都变，只在变化时重解析。 */
  renderedMarkdown(entry, width) {
    if (entry.markdownCache !== undefined && entry.markdownCache.text === entry.text && entry.markdownCache.width === width) {
      return entry.markdownCache.lines
    }
    const lines = renderMarkdown(entry.text, width)
    entry.markdownCache = { text: entry.text, width, lines }
    return lines
  }

  /** 当前会话的工作目录：优先用会话记录的 cwd，还没建会话时用进程 cwd。 */
  currentCwd() {
    const session = this.session ?? this.agent?.session
    const cwd = session?.header?.cwd
    return typeof cwd === 'string' && cwd !== '' ? cwd : process.cwd()
  }

  /** 异步刷新 git 分支/脏标记（每次最多一次，120ms 去抖）。 */
  refreshGit() {
    if (this.gitTimer !== null) return
    this.gitTimer = setTimeout(() => {
      this.gitTimer = null
      execFile('git', ['-C', this.currentCwd(), 'status', '--porcelain', '--branch'], { timeout: 2000 }, (error, stdout) => {
        if (this.quitting) return
        if (error) {
          this.git = null
          this.requestRender()
          return
        }
        const [head = '', ...rest] = stdout.split('\n')
        const match = /^## ([^.\s]+)/.exec(head)
        this.git = match === null ? null : { branch: match[1], dirty: rest.some((line) => line.trim() !== '') }
        this.requestRender()
      })
    }, 120)
  }

  /** 上下文占用：token-meter 的投影（有就显示，没有就不显示）。 */
  contextInfo() {
    const now = Date.now()
    if (now - this.contextCache.at < 500) return this.contextCache.value
    let value = null
    const session = this.session ?? this.agent?.session
    const meter = this.ctx.get('tokenMeter')
    if (session !== undefined && session !== null && meter !== undefined) {
      try {
        const pressure = meter.contextPressure(session)
        const used = pressure?.pressureTokens
        const window = pressure?.contextWindow
        if (Number.isFinite(used) && Number.isFinite(window) && window > 0) value = { used, window }
      } catch {
        // 投影还没就绪时不影响状态行
      }
    }
    // 只缓存"有值"的结果：还没产生用量时每帧重算，代价很小
    this.contextCache = value === null ? { at: 0, value: null } : { at: now, value }
    return value
  }

  /** 输入框上方的状态行：项目 · 分支 · 上下文占用。 */
  statusLine(cols) {
    const cwd = this.currentCwd()
    const name = cwd.split('/').filter((part) => part !== '').pop() ?? cwd
    const parts = [`≫ ${name}`]
    if (this.pendingQueue.length > 0) parts.push(`🕐 排队 ${this.pendingQueue.length}`)
    if (this.observing) parts.push('👁 观测中')
    if (this.git !== null) parts.push(`${this.git.branch}${this.git.dirty ? '*' : ''}`)
    const context = this.contextInfo()
    if (context !== null) {
      const percent = Math.round((context.used / context.window) * 100)
      parts.push(`ctx ${formatTokens(context.used)}/${formatTokens(context.window)} ${percent}%`)
    } else if (this.usage.input + this.usage.output > 0) {
      parts.push(`↑${formatTokens(this.usage.input)} ↓${formatTokens(this.usage.output)}`)
    }
    return dim(truncateText(` ${parts.join('  ·  ')}`, cols))
  }

  bodyLines(cols) {
    const width = Math.max(4, cols - 3)
    const out = []
    for (const entry of this.entries) {
      const prefix =
        entry.kind === 'user'
          ? ` ${cyan('›')} `
          : entry.kind === 'error'
            ? ` ${red('✗')} `
            : entry.kind === 'tool' || entry.kind === 'tool-done'
              ? ` ${dim('·')} `
              : '   '
      if (entry.kind === 'assistant' && entry.markdown) {
        for (const line of this.renderedMarkdown(entry, width)) out.push(`${prefix}${line}`)
        continue
      }
      const text = entry.kind === 'error' ? red(entry.text) : entry.kind === 'info' ? dim(entry.text) : entry.text
      const wrapped = wrapText(text, width)
      for (let i = 0; i < wrapped.length; i++) {
        out.push(`${i === 0 ? prefix : '   '}${wrapped[i]}`)
      }
    }
    return out
  }

  async quit(code) {
    if (this.quitting) return
    this.quitting = true
    await this.shutdown()
    const exit = this.ctx.get('appExit')
    if (typeof exit === 'function') exit(code)
    else process.exitCode = code
  }
}

function shortId(id) {
  return String(id).replace(/^session-/, '').slice(0, 8)
}

function formatTokens(value) {
  if (!Number.isFinite(value)) return '?'
  if (value >= 1_000_000) return `${(value / 1_000_000).toFixed(1)}M`
  if (value >= 1_000) return `${(value / 1_000).toFixed(1)}k`
  return String(value)
}

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Object.keys(value)) deepFreeze(value[key])
    Object.freeze(value)
  }
  return value
}

function extractText(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'text' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('')
}


function formatArguments(raw) {
  if (raw === undefined || raw === null || raw === '') return ''
  try {
    const parsed = JSON.parse(raw)
    const preferred = ['command', 'path', 'file_path', 'pattern', 'query', 'url', 'prompt', 'description']
    for (const key of preferred) {
      if (typeof parsed[key] === 'string') return truncateText(parsed[key].replace(/\s+/g, ' '), 90)
    }
    const text = JSON.stringify(parsed)
    return truncateText(text ?? '', 90)
  } catch {
    return truncateText(String(raw ?? '').replace(/\s+/g, ' '), 90)
  }
}

function describeError(error) {
  if (error === undefined || error === null) return '未知错误'
  if (typeof error === 'string') return error
  if (typeof error.message === 'string') return error.message
  if (typeof error.error?.message === 'string') return error.error.message
  try {
    return truncateText(JSON.stringify(error), 300)
  } catch {
    return String(error)
  }
}

function declineAll(questions) {
  const list = Array.isArray(questions) ? questions : []
  return { answers: list.map((question) => ({ id: question.id, selected: [], custom: '（跳过）' })) }
}
