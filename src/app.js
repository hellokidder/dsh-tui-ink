import { randomUUID } from 'node:crypto'
import { execFile, execFileSync, spawn } from 'node:child_process'
import { existsSync, globSync, mkdirSync, readFileSync, unlinkSync, writeFileSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'
import { appendFileSync, statSync, utimesSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { isKeyRelease, matchesKey, setCellDimensions } from '@earendil-works/pi-tui'
import { resolveFd } from './autocomplete.js'
import { ackPath, appAckPath, appRequestPath, readJson, removeFile, requestPath, writeJson } from './handoff.js'
import { KeyParser, Terminal } from './term.js'
import { buildBodyLayout, renderedMarkdownThrottled, toolRowLine } from './render/body-layout.js'
import { handlesAgentInteractiveRequest } from './session/interactive-request.js'
import { anchorAffixActive, deriveAffixTarget } from './affix-prompt.js'
import * as th from './theme.js'
import { buildWhaleBitmapPlacement, whaleBitmapSupported } from './whale-bitmap.js'
import { DEFAULT_CELL_ASPECT, FILLS, WhalePlayer, fitWhale } from './whale.js'

/** @typedef {import('./types.js').DshHostContext} DshHostContext */
/** @typedef {import('./types.js').SessionEvent} SessionEvent */

const LOCK_OWNER_TTL_MS = Number(process.env.DSH_TUI_INK_LOCK_PROBE_TTL_MS) || 2500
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

/** 本地命令表：`/` 菜单、/help 面板与补全都从这里取（group/primary/requires 驱动分组与渐进披露）。 */
const LOCAL_COMMANDS = [
  { name: 'help', group: '通用', description: '查看命令与快捷键', primary: true },
  { name: 'new', group: '会话', description: '新建会话', primary: true },
  { name: 'resume', group: '会话', description: '打开/切换会话（只读观察）', primary: true },
  { name: 'clear', group: '会话', description: '清空转录', primary: true },
  { name: 'yield', group: '会话', description: '让出会话所有权', primary: false },
  { name: 'model', group: '模式', description: '查看当前模型', primary: true },
  { name: 'mode', group: '模式', description: '切换对话模式（preset）', primary: true, requires: 'agentPresets' },
  { name: 'theme', group: '视图', description: '切换配色主题', primary: false },
  { name: 'spinner', group: '视图', description: '运行中 loading 样式', primary: false },
  { name: 'style', group: '视图', description: '输入框样式 card/plain', primary: false },
  { name: 'aspect', group: '视图', description: '校准字符格比例', primary: false },
  { name: 'fill', group: '视图', description: '鲸鱼填充方式', primary: false },
  { name: 'logs', group: '视图', description: '查看 console 日志', primary: false },
  { name: 'orca', group: '其它', description: '播放虎鲸动画', primary: false },
  { name: 'reload', group: '其它', description: '热重载插件', primary: false },
  { name: 'quit', group: '其它', description: '退出', primary: false },
]
const SELF = fileURLToPath(import.meta.url)
/** 热重载前记下当前会话，新实例启动时据此恢复（一次性）。 */
const reloadMarker = () => join(process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'tui-ink-reload.json')
/** 主题偏好：/theme 写入，启动时读；DSH_TUI_INK_THEME 环境变量优先。 */
const themeFile = (home) => join(home, 'tui-ink-theme.json')
function loadThemePreference(home) {
  const env = process.env.DSH_TUI_INK_THEME
  if (typeof env === 'string' && env !== '') {
    if (th.setTheme(env.trim())) return
  }
  try {
    const data = JSON.parse(readFileSync(themeFile(home), 'utf8'))
    if (typeof data?.theme === 'string') th.setTheme(data.theme)
  } catch {
    // 没有偏好文件就用默认主题
  }
}
function saveThemePreference(home, name) {
  try {
    mkdirSync(dirname(themeFile(home)), { recursive: true })
    writeFileSync(themeFile(home), JSON.stringify({ theme: name }))
  } catch {
    // 写不进去就只对当前进程生效
  }
}
// DSH_TUI_INK_DEBUG=1 时把收到的每个事件类型和载荷字段名追加到日志，
// 用来核对"这个事件到底长什么样"，不用靠猜。
const DEBUG_LOG = process.env.DSH_TUI_INK_DEBUG_LOG ?? '/tmp/dsh-tui-ink-events.log'
const SHOW_CURSOR = '\x1b[?25h'
const HIDE_CURSOR = '\x1b[?25l'

/**
 * 运行中 spinner 样式（/spinner 切换，写 ~/.dsh/tui-ink-spinner.json，DSH_TUI_INK_SPINNER 环境变量优先）。
 * 这几组字形在 Meslo 字体里的墨迹中心都约在中文标题的基线上（中心 24.5 左右）；
 * braille 的 ⠋ 系列偏高，留作选项。
 */
const SPINNER_STYLES = {
  half: { label: '半圆', frames: ['◐', '◓', '◑', '◒'] },
  pie: { label: '扇形', frames: ['◴', '◷', '◶', '◵'] },
  square: { label: '方块', frames: ['◰', '◳', '◲', '◱'] },
  braille: { label: '圆点', frames: ['⣾', '⣽', '⣻', '⢿', '⡿', '⣟', '⣯', '⣷'] },
  sparkle: { label: '闪星', frames: ['·', '✢', '✳', '✶', '✻', '✽'] },
  line: { label: '斜线', frames: ['|', '/', '-', '\\'] },
  dots: { label: '点阵', frames: ['⠋', '⠙', '⠹', '⠸', '⠼', '⠴', '⠦', '⠧', '⠇', '⠏'] },
}
let spinnerStyleName = 'braille'
let SPINNER = SPINNER_STYLES.braille.frames
/** 设为 1 时运行中 loading 用静态「…」，不播帧动画。 */
const REDUCE_MOTION = process.env.DSH_TUI_INK_REDUCE_MOTION === '1'
function spinnerChar(frame = 0) {
  return REDUCE_MOTION ? '…' : SPINNER[frame % SPINNER.length]
}

/** ── 思考过程（step process）摘要：分类/文案对齐 DSH App 的 message.stepProcess 口径 ── */
const PROCESS_TOOL_CATEGORY = {
  read: 'read',
  read_image: 'readImage',
  write: 'write',
  edit: 'edit',
  bash: 'commands',
  grep: 'search',
  glob: 'search',
  web_search: 'webSearch',
  web_fetch: 'webFetch',
}
const PROCESS_DONE_LABEL = {
  thinking: '已完成分析',
  read: '已读取文件',
  readImage: '已读取图片',
  write: '已写入文件',
  search: '已搜索代码',
  edit: '修改了文件',
  commands: '执行了命令',
  code: '运行了代码',
  webSearch: '已搜索网页',
  webFetch: '已访问网页',
  subagents: '已协调子智能体',
  plan: '更新了计划',
  questions: '向用户提出了问题',
  tools: '已调用工具',
  context: '已注入上下文',
}
const PROCESS_LIVE_LABEL = {
  thinking: '正在分析请求',
  read: '正在读取文件',
  readImage: '正在读取图片',
  write: '正在写入文件',
  search: '正在搜索代码',
  edit: '正在编辑文件',
  commands: '正在运行命令',
  code: '正在运行代码',
  webSearch: '正在搜索网页',
  webFetch: '正在访问网页',
  subagents: '正在协调子智能体',
  plan: '正在更新计划',
  questions: '等待你的操作',
  tools: '正在调用工具',
}
function processCategory(toolName) {
  return PROCESS_TOOL_CATEGORY[String(toolName ?? '')] ?? 'tools'
}
/** 运行中过程区封顶显示的行数（更多内容用 Ctrl+O / 点击展开）。 */
const PROCESS_PREVIEW_ROWS = 5

/** App formatRunDuration 的中文口径：不足 1 分钟只显示「N秒」，超过则「N分M秒」。 */
function formatRunDuration(ms) {
  const total = Math.max(0, Math.floor(ms / 1000))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor(total / 60) % 60
  const seconds = total % 60
  if (hours > 0) return `${hours}小时${minutes}分${seconds}秒`
  if (total >= 60) return `${minutes}分${seconds}秒`
  return `${seconds}秒`
}
const spinnerFile = (home) => join(home, 'tui-ink-spinner.json')
function setSpinnerStyle(name) {
  if (!Object.hasOwn(SPINNER_STYLES, name)) return false
  spinnerStyleName = name
  SPINNER = SPINNER_STYLES[name].frames
  return true
}
function loadSpinnerPreference(home) {
  const env = process.env.DSH_TUI_INK_SPINNER
  if (typeof env === 'string' && env !== '' && setSpinnerStyle(env.trim())) return
  try {
    const data = JSON.parse(readFileSync(spinnerFile(home), 'utf8'))
    if (typeof data?.spinner === 'string') setSpinnerStyle(data.spinner)
  } catch {
    // 没有偏好文件就用默认样式
  }
}
function saveSpinnerPreference(home, name) {
  try {
    mkdirSync(dirname(spinnerFile(home)), { recursive: true })
    writeFileSync(spinnerFile(home), JSON.stringify({ spinner: name }))
  } catch {
    // 写不进去就只对当前进程生效
  }
}

/**
 * 一台最小可用的终端 UI。
 *
 * 职责边界很清楚：它只做「把 ctx 上的事件变成字符、把按键变成 ctx 上的调用」。
 * 它不拥有 agent 生命周期（ctx.agents 拥有），也不拥有会话（session 拥有）。
 */
export class InkApp {
  /** @param {DshHostContext} ctx */
  constructor(ctx, config, options = {}) {
    this.ctx = ctx
    this.config = config ?? {}
    this.lastCols = 100
    this.lastRows = 30
    loadThemePreference(this.dshHome())
    loadSpinnerPreference(this.dshHome())
    this.entries = []
    this.bodyLayoutSliceCache = new WeakMap()
    this.input = ''
    this.cursor = 0
    this.status = 'idle'
    this.statusDetail = ''
    this.modal = null
    // 转录滚动：绝对 scrollTop（0 = 最上面）；followBottom = 贴底跟随新内容
    this.scrollTop = 0
    this.followBottom = true
    this.maxScrollTop = 0
    // affix-prompt 状态：当前吸顶消息（0 = none，k = userSpans[k-1]）· 上一帧高度 · 接管迟滞
    this.affix = { active: 0, lastActive: -1, takeoverDrop: 0, height: 0, needsAnchor: true }
    this.restoring = false
    this.sessionId = null
    this.session = null
    this.handle = null
    this.agent = null
    this.current = null
    this.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    this.modelLabel = ''
    this.sessionTitle = ''
    this.planActive = false
    this.permissionPreset = ''
    this.agentPreset = ''
    this.quitting = false
    this.frameTimer = null
    this.spinnerTimer = null
    this.spinnerFrame = 0
    this.disposers = []
    this.toolOpen = undefined
    this.toolEntries = new Map()
    // 思考过程（turn process）：每个 turn 的状态（groups / open / closed）、点击命中表
    this.turnStates = []
    this.currentTurnState = null
    this.currentGroup = null
    this.currentTurn = null
    this.turnStartedAt = 0
    this.turnHeaderHits = new Map()
    // 输入框下方的短状态提示（观测/交接这类状态文字，不放进转录内容区）
    this.footerNotice = null
    this.footerNoticeTimer = null
    this.git = null
    this.gitTimer = null
    this.contextCache = { at: 0, value: null }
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
    this.appRequestTimer = null
    this.yieldToAppBusy = false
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
    this.whaleBitmapCache = { index: -1, cols: 0, bodyRows: 0, placement: null }
    this.lockOwnerProbeCache = null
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
    // /reload 写了恢复标记时，先标记 restoring：首次渲染不要闪欢迎卡片，等会话历史重放完直接显示对话
    this.restoring = existsSync(reloadMarker())
    if (this.host !== null) {
      this.host.start()
    } else {
      this.term.start()
      // 问终端要像素尺寸：回了就按真实格子比例重算，不回就用默认 2.6
      this.term.queryMetrics?.()
    }
    this.subscribe()
    // App 端输入时（handoff.app-request.json）自动让出会话所有权
    this.appRequestTimer = setInterval(() => {
      void this.maybeYieldToApp()
    }, 150)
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
    let restored = false
    try {
      const marker = reloadMarker()
      if (existsSync(marker)) {
        const payload = JSON.parse(readFileSync(marker, 'utf8'))
        unlinkSync(marker)
        if (typeof payload.sessionId === 'string' && payload.sessionId !== '') {
          await this.resumeAfterReload(payload.sessionId, payload.owner === true)
          restored = true
        }
      }
    } catch (error) {
      this.push('error', `热重载恢复失败：${describeError(error)}`)
    } finally {
      this.restoring = false
    }
    // build 信息放进欢迎卡片 / /help 面板，不再 push 成 info 条目（不然空会话欢迎页会被顶掉）
    this.buildLabel = build
    // 和网页端首页一样：冷启动自动播一次鲸鱼跃起；/reload 恢复会话时不播，保持无缝；/whale 可重播
    this.refreshGit()
    if (!restored) {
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
    }
    this.requestRender()
  }

  /** 热重载后的恢复：重组合还在启动其它插件，agent 工厂可能几百毫秒后才注册好。 */
  async resumeAfterReload(sessionId, wasOwner = false) {
    const deadline = Date.now() + 15000
    let lastError
    while (Date.now() < deadline) {
      try {
        await this.watchSession(sessionId)
        // 重载前是持有者：重新取回写锁（旧实例的 handle 还在 dispose 就由 acquireOwnership 的轮询等待）
        if (wasOwner) this.acquireOwnership()
        return
      } catch (error) {
        lastError = error
        if (!/no agent factory registered/.test(describeError(error))) throw error
        await new Promise((resolve) => setTimeout(resolve, 200))
      }
    }
    throw lastError ?? new Error(`热重载后恢复会话 ${shortId(sessionId)} 超时`)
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
    on('agent/disposed', ({ agent }) => {
      if (!this.isMine(agent) || this.agent !== agent) return
      // 我们的写句柄被别人释放了（例如 App 端输入触发让出）：退回只读观察，别让 UI 卡在“持有”状态。
      const id = this.sessionId
      const cursor = typeof this.session?.seq === 'number' ? this.session.seq + 1 : 0
      this.handle = null
      this.agent = null
      this.session = null
      this.owner = false
      this.status = 'idle'
      this.setFooterNotice('会话已被释放，转为只读观察')
      void this.startObserving(id, cursor).then(() => this.pollObserved())
      this.requestRender()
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
    if (this.footerNoticeTimer !== null) clearTimeout(this.footerNoticeTimer)
    this.footerNoticeTimer = null
    clearInterval(this.spinnerTimer)
    clearInterval(this.whaleTimer)
    this.frameTimer = null
    this.spinnerTimer = null
    this.whaleTimer = null
    this.resolveModal('cancelled')
    this.stopObserving()
    this.closePicker()
    if (this.appRequestTimer !== null) clearInterval(this.appRequestTimer)
    this.appRequestTimer = null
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

  /**
   * 为 agents.create/resume 准备 agent preset 的挂载 setup（与 Web/App 的 session-controller 一致）：
   * resolve 出 preset id，然后在这个 agent 的 setup 里 mount 它的插件树。
   * 没有 agentPresets 服务（旧 profile / host-plane 模式）时返回 undefined。
   */
  async composePreset(presetId) {
    const presets = this.ctx.get('agentPresets')
    if (typeof presets?.resolve !== 'function' || typeof presets?.mount !== 'function') return undefined
    try {
      const resolved = await presets.resolve(presetId === '' || presetId === undefined ? undefined : presetId)
      const id = resolved?.id
      if (typeof id !== 'string' || id === '') return undefined
      return {
        id,
        setup: async (agentCtx) => {
          await presets.mount(agentCtx, id)
        },
      }
    } catch {
      return undefined
    }
  }

  /** preset id → 显示名（内置 5 套的中文名；未知 id 原样显示）。 */
  presetLabelOf(id) {
    const names = { standard: '标准模式', chat: '聊天模式', minimal: '极简模式', cordis: '创造模式', ptc: 'PTC 模式' }
    return names[id] ?? id
  }

  async ensureAgent() {
    if (this.agent !== null) return this.agent
    const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.()
    this.sessionId = `session-${randomUUID()}`
    if (selection) this.modelLabel = `${selection.provider}/${selection.model}`
    const preset = await this.composePreset(undefined)
    this.handle = await this.ctx.agents.create({
      sessionId: this.sessionId,
      meta: { cwd: process.cwd(), ...(preset === undefined ? {} : { agentPreset: preset.id }) },
      agentOptions: selection ? { ...selection } : undefined,
      ...(preset === undefined ? {} : { setup: preset.setup }),
    })
    if (preset !== undefined) this.agentPreset = preset.id
    this.agent = this.handle.agent
    this.session = this.agent.session
    this.refreshGit()
    return this.agent
  }

  async submit(rawText) {
    const source = rawText ?? (this.editor !== null ? this.editor.getText() : this.input)
    const text = source.trim()
    if (text === '') return
    const localName = text.startsWith('/') ? (text.slice(1).split(/\s+/)[0] ?? '') : ''
    const clearInput = () => {
      this.input = ''
      if (this.editor !== null) this.editor.setText('')
      this.cursor = 0
    }
    // 只读观察（watch）中：本地命令照常执行；普通消息自动获取所有权，拿到后再发出去
    if (this.observing && this.agent === null) {
      if (text.startsWith('/') && this.isLocalCommand(localName)) {
        clearInput()
        await this.runCommand(text)
        return
      }
      clearInput()
      this.scrollToBottom()
      this.editor?.addToHistory?.(text)
      this.push('user', text)
      this.pendingQueue.push(text)
      this.setFooterNotice('只读观察中：正在获取会话所有权，拿到后自动发送…')
      this.requestRender()
      this.acquireOwnership()
      return
    }
    clearInput()
    this.scrollToBottom()
    if (text.startsWith('/') && this.isLocalCommand(localName)) {
      await this.runCommand(text)
      return
    }
    this.editor?.addToHistory?.(text)
    this.push('user', text)
    this.requestRender()
    await this.deliver(text)
  }

  /** 用户消息已画进转录后的发送动作：宿主命令走命令通道，其余作为用户消息发给模型。 */
  async deliver(text) {
    if (text.startsWith('/')) {
      const name = text.slice(1).split(/\s+/)[0] ?? ''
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
        for (const line of this.helpLines(Math.max(30, (this.lastCols ?? 100) - 2))) this.push('panel', line)
        break
      case 'theme': {
        const names = th.THEME_NAMES
        if (argument === '') {
          this.push('info', `当前主题：${th.themeName()}（可选：${names.join(' / ')}）`)
          this.push('info', '切换：/theme <名字>')
          break
        }
        const next = argument.trim()
        if (!th.setTheme(next)) {
          this.push('error', `未知主题：${next}（可选：${names.join(' / ')}）`)
          break
        }
        saveThemePreference(this.dshHome(), next)
        this.push('info', `主题已切换：${next}`)
        break
      }
      case 'spinner': {
        const names = Object.keys(SPINNER_STYLES)
        if (argument === '') {
          this.push('info', `当前 loading 样式：${spinnerStyleName}（${SPINNER_STYLES[spinnerStyleName].label} ${SPINNER.join('')}）`)
          this.push('info', `可选：${names.map((name) => `${name}=${SPINNER_STYLES[name].label}`).join(' / ')}`)
          this.push('info', '切换：/spinner <名字>，例如 /spinner braille')
          break
        }
        const next = argument.trim()
        if (!setSpinnerStyle(next)) {
          this.push('error', `未知 loading 样式：${next}（可选：${names.join(' / ')}）`)
          break
        }
        saveSpinnerPreference(this.dshHome(), next)
        this.push('info', `loading 样式已切换：${next}（${SPINNER_STYLES[next].label}）`)
        break
      }
      case 'model':
        this.push('info', `当前模型：${this.modelLabel || '(未选择)'}`)
        break
      case 'mode':
      case 'preset': {
        const presets = this.ctx.get('agentPresets')
        if (typeof presets?.list !== 'function') {
          this.push('info', '当前 profile 没有启用 agent preset（对话模式）')
          break
        }
        let modes = []
        try {
          modes = await presets.list()
        } catch (error) {
          this.push('error', `读取对话模式失败：${describeError(error)}`)
          break
        }
        if (argument === '') {
          const current = this.agentPreset
          this.push('info', `对话模式：${modes.map((row) => `${this.presetLabelOf(row.id)}${row.id === current ? ' ←当前' : ''}`).join(' / ') || '（无）'}`)
          this.push('info', '切换：/mode <id>')
          break
        }
        if (this.agent === null) {
          this.push('error', '先进入一个会话再切换对话模式')
          break
        }
        try {
          await presets.select(this.agent, argument)
          this.agentPreset = argument
          this.push('info', `对话模式已切换：${this.presetLabelOf(argument)}`)
        } catch (error) {
          this.push('error', `切换对话模式失败：${describeError(error)}`)
        }
        break
      }
      case 'clear':
        this.entries = []
        this.resetScroll()
        this.resetProcessState()
        break
      case 'resume': {
        // 统一走选择器：不再支持 /resume <n|id> 与 --force/--observe
        await this.openPicker()
        break
      }
      case 'yield': {
        if (this.agent === null) {
          this.push('info', '当前没有持有会话（已经处于观测模式）')
          break
        }
        const id = this.sessionId
        await this.yieldSession(`已让出会话 ${shortId(id)}；其它窗口现在可以写入，你输入内容时会自动取回所有权`)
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
      case 'reload': {
        // 1) 写恢复标记，新实例起来后会 /resume 回当前会话；
        // 2) 碰一下入口文件 mtime，让 root 监听（dev/hmr.yml）能感知；
        // 3) 主动让宿主的 HMR 重新组合 profile：它会把改过的模块逐出并重启受影响的插件
        //    （包括本插件）。这一步不依赖 hmr.root 配置，/reload 才会真的生效。
        try {
          const marker = reloadMarker()
          mkdirSync(dirname(marker), { recursive: true })
          writeFileSync(
            marker,
            JSON.stringify({ sessionId: this.sessionId, owner: this.owner && this.agent !== null }),
          )
          const now = new Date()
          utimesSync(SELF, now, now)
          const hmr = this.ctx.get('hmr')
          if (typeof hmr?.runExclusive === 'function' && typeof hmr?.reconcileProfile === 'function') {
            this.push('info', '热重载：正在重新组合插件，新实例会自动恢复当前会话…')
            this.requestRender()
            void hmr.runExclusive(() => hmr.reconcileProfile()).catch((error) => {
              process.stderr.write(`[dsh-tui-ink] reload failed: ${error?.stack ?? error}\n`)
            })
          } else {
            this.push('info', '热重载：已触发（需要宿主 HMR 监听本目录，例如加 dev/hmr.yml）')
          }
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
          this.whaleBitmapCache = { index: -1, cols: 0, bodyRows: 0, placement: null }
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
          this.whaleBitmapCache = { index: -1, cols: 0, bodyRows: 0, placement: null }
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
        this.resetScroll()
        this.resetProcessState()
        this.setFooterNotice('已开启新会话')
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
    this.stopTakeover()
    // 队列属于当前这次所有权尝试；切会话 / 新建 / 让出后不能把它带进另一个会话
    this.pendingQueue = []
    const handle = this.handle
    this.handle = null
    this.agent = null
    this.session = null
    this.sessionId = null
    this.current = null
    this.resetProcessState()
    this.sessionTitle = ''
    this.planActive = false
    this.permissionPreset = ''
    this.agentPreset = ''
    this.status = 'idle'
    try {
      await handle?.dispose?.()
    } catch {}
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
      const plan = rows.plan?.val
      const permissions = rows.permissions?.val
      const agentPreset = rows.agentPreset?.val
      return {
        title: typeof title === 'string' && title !== '' ? title : undefined,
        running: open !== undefined && open !== null,
        planActive: plan?.active === true,
        permission: typeof permissions?.preset === 'string' ? permissions.preset : '',
        agentPreset: typeof agentPreset === 'string' ? agentPreset : '',
      }
    } catch {
      return undefined
    }
  }

  /** 用投影缓存补全顶栏信息（事件里没带标题/模式时用；读不到就保持原样）。 */
  applyCachedSessionMeta() {
    if (this.sessionId === null) return
    const info = this.cachedSessionInfo(this.sessionId)
    if (info === undefined) return
    if (this.sessionTitle === '' && info.title !== undefined) this.sessionTitle = info.title
    if (this.agentPreset === '' && info.agentPreset !== '') this.agentPreset = info.agentPreset
    if (this.permissionPreset === '' && info.permission !== '') this.permissionPreset = info.permission
    this.planActive = info.planActive === true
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
   * 打开/切换会话：一律直接进入只读观察（watch），不抢写锁；
   * 用户输入消息时再自然获取会话所有权（见 submit / acquireOwnership）。
   */
  async watchSession(id) {
    if (this.sessionId === id && (this.agent !== null || this.observing)) {
      this.setFooterNotice('已经是当前会话')
      this.requestRender()
      return
    }
    await this.resetAgent()
    this.stopObserving()
    this.entries = []
    this.resetScroll()
    this.usage = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }
    this.resetProcessState()
    this.current = null

    // 一次性读全量历史重放（比 700ms 轮询一页快），之后只跟增量
    let events = []
    let header
    try {
      const snapshot = await this.ctx.get('sessionQuery')?.readSession?.(id)
      if (snapshot !== undefined && snapshot !== null) {
        events = snapshot.events ?? []
        header = snapshot.session
      }
    } catch {
      // 读不到历史就空着，后续增量补
    }
    for (const event of events) this.replayEvent(event)
    let cursor = 0
    const last = events[events.length - 1]
    if (last !== undefined && typeof last.seq === 'number') cursor = last.seq + 1

    await this.startObserving(id, cursor)
    this.applyCachedSessionMeta()
    this.refreshGit()
    const project = (header?.cwd ?? this.currentCwd()).split('/').filter((part) => part !== '').pop() ?? ''
    this.setFooterNotice(`只读观察 ${shortId(id)} · ${project} · 历史 ${events.length} 条；输入消息会自动获取会话所有权`)
    this.requestRender()
  }

  /**
   * 把一条历史事件画进转录（只处理用户可见的那几类）。
   * @param {SessionEvent} event
   */
  replayEvent(event) {
    const data = event.data
    if (data === undefined) return
    switch (event.type) {
      case 'turn/start':
        this.beginTurn(data, event.time)
        return
      case 'turn/end':
        this.endTurn(event.time, data.reason)
        return
      case 'user/message': {
        if (data.source?.kind !== 'user') return
        const text = extractText(data)
        if (text !== '') {
          this.flushGroup()
          this.push('user', text)
        }
        return
      }
      case 'assistant/message': {
        this.noteReasoning(data.turn, event.time, extractReasoning(data.message))
        const text = extractText(data.message)
        if (text !== '') {
          this.flushGroup()
          this.push('assistant', text, { markdown: true })
        }
        this.addUsage(data.usage)
        return
      }
      case 'session/title':
        if (typeof data.title === 'string' && data.title !== '') this.sessionTitle = data.title
        return
      case 'plan/mode':
        this.planActive = data.active === true
        return
      case 'permission/preset':
        if (typeof data.preset === 'string') this.permissionPreset = data.preset
        return
      case 'agent-preset/selected':
        if (typeof data.agentPreset === 'string') this.agentPreset = data.agentPreset
        return
      case 'tool/call':
        this.noteToolCall(data.turn, event.time, data)
        return
      case 'tool/result':
        this.noteToolResult(data, event.time)
        return
      default:
        return
    }
  }

  onStream(agent, frame) {
    if (!this.isMine(agent)) return
    if (frame.type === 'chunk') {
      const chunk = frame.chunk
      if (chunk?.type === 'reasoning-delta' && chunk.text) {
        if (this.currentTurn === null) return
        const group = this.ensureGroup(this.currentTurn, Date.now())
        const last = group.members[group.members.length - 1]
        if (last !== undefined && last.type === 'reasoning') last.text += chunk.text
        else group.members.push({ type: 'reasoning', text: chunk.text })
        this.requestRender()
        return
      }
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
        this.beginTurn(data, event.time)
        this.status = 'running'
        this.requestRender()
        break
      case 'assistant/message': {
        this.noteReasoning(data.turn, event.time, extractReasoning(data.message))
        const text = extractText(data.message)
        if (text !== '') this.flushGroup()
        if (this.current !== null) {
          if (this.current.text === '') this.current.text = text
          this.current.streaming = false
          this.current = null
        } else if (text !== '') {
          this.push('assistant', text, { markdown: true })
        }
        this.addUsage(data.usage)
        this.requestRender()
        break
      }
      case 'tool/call':
        this.noteToolCall(data.turn, event.time, data)
        this.requestRender()
        break
      case 'tool/result':
        this.noteToolResult(data, event.time)
        this.requestRender()
        break
      case 'turn/end':
        this.status = 'idle'
        this.current = null
        this.endTurn(event.time, data.reason)
        this.refreshGit()
        this.requestRender()
        break
      case 'session/title':
        if (typeof data.title === 'string' && data.title !== '') this.sessionTitle = data.title
        this.requestRender()
        break
      case 'plan/mode':
        this.planActive = data.active === true
        this.requestRender()
        break
      case 'permission/preset':
        if (typeof data.preset === 'string') this.permissionPreset = data.preset
        this.requestRender()
        break
      case 'agent-preset/selected':
        if (typeof data.agentPreset === 'string') this.agentPreset = data.agentPreset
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
    if (!handlesAgentInteractiveRequest(this, request)) {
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
    if (!handlesAgentInteractiveRequest(this, request)) {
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
      return execFileSync('ps', ['-ww', '-o', 'command=', '-p', String(pid)], { encoding: 'utf8' }).trim()
    } catch {
      return '(未知进程)'
    }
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
    const cursor = typeof this.session?.seq === 'number' ? this.session.seq + 1 : 0
    await this.resetAgent()
    this.owner = false
    if (id !== null) await this.startObserving(id, cursor)
    this.setFooterNotice(`空闲 ${this.idleYieldSeconds}s，已让出会话（其它窗口可写入；你输入时会自动取回所有权）`)
    this.requestRender()
  }

  /** 打开会话选择器（全屏 modal，两个 Tab + 模糊搜索）。 */
  closePicker() {
    if (this.pickerTimer !== undefined && this.pickerTimer !== null) clearInterval(this.pickerTimer)
    this.pickerTimer = null
    this.picker = null
    this.lockOwnerProbeCache = null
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

  /** 批量 lsof 当前可见页的 session.lock；结果按路径集缓存，减少 2.5s 轮询外的重复探测。 */
  async probeVisibleLockOwners(paths) {
    const owners = new Map()
    if (paths.length === 0) return owners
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
    return owners
  }

  async probeOwnerKinds(owners) {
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
    return kinds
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
    const pathsKey = paths.slice().sort().join('\0')
    const now = Date.now()
    let owners
    let kinds
    const cached = this.lockOwnerProbeCache
    if (cached !== null && cached.pathsKey === pathsKey && cached.expiresAt > now) {
      owners = cached.owners
      kinds = cached.kinds
    } else {
      owners = await this.probeVisibleLockOwners(paths)
      kinds = await this.probeOwnerKinds(owners)
      this.lockOwnerProbeCache = { pathsKey, owners, kinds, expiresAt: now + LOCK_OWNER_TTL_MS }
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
    picker.index = Math.min(Math.max(picker.index, 0), maxIndex)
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
      (picker.tab === 'workspace' ? th.selected(' 本工作区 ') : th.muted(' 本工作区 ')) +
      th.faint('│') +
      (picker.tab === 'all' ? th.selected(' 全部对话 ') : th.muted(' 全部对话 '))

    const lines = []
    const pageLabel = th.faint(`第 ${page + 1}/${pages} 页`)
    const titleLeft = ` ${th.title('会话')} ${th.faint(`· ${items.length} 个 · 按更新时间`)}`
    lines.push(
      truncateText(
        titleLeft + ' '.repeat(Math.max(1, cols - visibleWidth(titleLeft) - visibleWidth(pageLabel) - 1)) + pageLabel,
        cols,
      ),
    )
    lines.push(truncateText(`  ${tabs}`, cols))
    const queryText = picker.query === '' ? th.faint('输入名称筛选') : th.title(picker.query)
    lines.push(truncateText(` ${th.accent('⌕')} ${queryText}${th.accent('▌')}`, cols))
    lines.push(th.border(` ${'─'.repeat(Math.max(1, cols - 2))}`))

    if (picker.loading) {
      lines.push(`  ${th.muted('加载中…')}`)
      while (lines.length < rows - 1) lines.push('')
      lines.push(truncateText(` ${th.faint('Esc')} ${th.muted('取消')}`, cols))
      return { lines: lines.slice(0, rows), cursor: null }
    }
    if (items.length === 0) {
      lines.push(`  ${th.muted('没有匹配的会话')}`)
      while (lines.length < rows - 1) lines.push('')
      lines.push(truncateText(` ${th.faint('输入名称筛选')} ${th.faint('·')} ${th.accent('Esc')} ${th.muted('取消')}`, cols))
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
      const time = relativeTime(item.updatedAt, now)
      const owner = this.pickerOwnerLabel(item)
      const ownerText = owner.text
      const plainStatus = item.running ? (ownerText === '空闲' ? '运行中' : `${ownerText}▶`) : ownerText
      const styledStatus = item.running
        ? th.warn(plainStatus)
        : owner.owner
          ? ownerText === '本机'
            ? th.accent(plainStatus)
            : th.warn(plainStatus)
          : th.faint(plainStatus)
      const dir = item.cwd.split('/').filter((part) => part !== '').pop() ?? ''
      if (wide) {
        const metaWidth = 2 + 12 + 2 + 10 + 2 + 11
        const titleWidth = Math.max(8, cols - 6 - metaWidth)
        const title = truncateText(item.title, titleWidth)
        const dirText = truncateText(dir, 12)
        if (selected) {
          const plainRow = `❯ ${number} ${padRight(title, titleWidth)}  ${padRight(dirText, 12)}  ${padRight(plainStatus, 10)}  ${padLeft(time, 11)}`
          lines.push(th.selected(padRight(plainRow, cols - 1)))
        } else {
          const row =
            `  ${th.faint(number)} ${padRight(title, titleWidth)}` +
            `  ${th.faint(padRight(dirText, 12))}` +
            `  ${padRight(styledStatus, 10)}` +
            `  ${th.faint(padLeft(time, 11))}`
          lines.push(truncateAnsi(row, cols))
        }
      } else {
        const titleWidth = Math.max(8, cols - 5)
        const title = truncateText(item.title, titleWidth)
        if (selected) {
          lines.push(th.selected(padRight(`❯ ${number} ${title}`, cols - 1)))
        } else {
          lines.push(truncateAnsi(`  ${th.faint(number)} ${title}`, cols))
        }
        const meta = `${th.faint(truncateText(dir, 14))} ${th.faint('·')} ${styledStatus} ${th.faint('·')} ${th.faint(time)}`
        lines.push(truncateAnsi(`      ${meta}`, cols))
      }
    }
    while (lines.length < rows - 1) lines.push('')
    const key = (text) => th.accent(text)
    const join = (...parts) => parts.join(th.faint(' · '))
    const hinted = wide
      ? join(
          `${key('数字')} 直选`,
          `${key('↑↓')} 移动`,
          `${key('⇥/←→')} 切换`,
          `${key('Enter')} 打开（只读观察）`,
          `${key('Esc')} 取消`,
        )
      : join(`${key('↑↓')} 移动`, `${key('Enter')} 打开`, `${key('Esc')} 取消`)
    lines.push(truncateAnsi(` ${hinted}`, cols))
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
    if (picker === null) {
      if ((event.type === 'click' || event.type === 'press') && this.turnHeaderHits.has(event.y)) {
        this.toggleTurnProcess(this.turnHeaderHits.get(event.y))
        return { handled: true, render: true }
      }
      return undefined
    }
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
    void this.openFromPicker(item)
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
      if (item !== undefined) void this.openFromPicker(item)
      return
    }
    // 数字直选：搜索框为空时，1-9 直接打开对应行
    if (picker.query === '' && /^[1-9]$/.test(data)) {
      const item = items[Number(data) - 1]
      this.closePicker()
      if (item !== undefined) void this.openFromPicker(item)
      return
    }
    // 其余可见字符进搜索框
    if (!data.startsWith('\u001b')) {
      picker.query += data.replace(/[\r\n]+/g, ' ')
      picker.index = 0
      this.requestRender()
    }
  }

  /** 从选择器打开一个会话：一律进入只读观察（watch），输入消息时再获取所有权。 */
  async openFromPicker(item) {
    try {
      await this.watchSession(item.id)
    } catch (error) {
      this.push('error', `打开会话失败：${describeError(error)}`)
      this.requestRender()
    }
  }

  /** 让出当前会话：释放写句柄（锁），然后以只读观察者身份继续留在会话里。 */
  /** 让出当前会话：释放写句柄（锁），然后以只读观察者身份继续留在会话里。 */
  async yieldSession(reason) {
    if (this.agent === null) return false
    const id = this.sessionId
    const cursor = typeof this.session?.seq === 'number' ? this.session.seq + 1 : 0
    await this.resetAgent()
    this.owner = false
    if (id !== null) await this.startObserving(id, cursor)
    if (reason !== undefined) this.setFooterNotice(reason)
    this.requestRender()
    return true
  }

  /**
   * App 端用户输入触发（handoff.app-request.json）：空闲就温柔让出写锁让 App 接手；
   * 正在跑回合就先记 ack=waiting，等这一轮结束再让出（和 peer 让出逻辑一致）。
   */
  async maybeYieldToApp() {
    if (this.yieldToAppBusy || !this.owner || this.agent === null || this.sessionId === null) return
    const id = this.sessionId
    const home = this.dshHome()
    const request = readJson(appRequestPath(home, id))
    if (request === undefined || request?.from !== 'app' || request?.pid === process.pid) return
    const ack = appAckPath(home, id)
    if (this.status === 'running') {
      const current = readJson(ack)
      if (current?.status !== 'waiting') writeJson(ack, { by: 'tui', status: 'waiting', at: Date.now() })
      return
    }
    this.yieldToAppBusy = true
    try {
      writeJson(ack, { by: 'tui', status: 'released', at: Date.now() })
      await this.yieldSession('App 端有输入，已让出会话所有权（继续只读观察）')
    } finally {
      this.yieldToAppBusy = false
    }
  }

  /** 以只读方式跟随会话日志（读句柄不占锁）；fromSeq = 从哪个 seq 开始跟增量。 */
  async startObserving(id, fromSeq = 0) {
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
    this.readCursor = fromSeq
    this.observeTimer = setInterval(() => {
      void this.pollObserved()
    }, 250)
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

  /** 获取会话所有权：写 request 文件 + 轮询 resume，直到占用者让出写锁。 */
  acquireOwnership() {
    if (this.takeoverTimer !== null || this.sessionId === null) return
    const id = this.sessionId
    const home = this.dshHome()
    const request = requestPath(home, id)
    const ack = ackPath(home, id)
    writeJson(request, { from: 'ui', pid: process.pid, at: Date.now() })
    removeFile(ack)
    const startedAt = Date.now()
    let noticed = ''
    let timer = null
    const attempt = () => {
      void (async () => {
        if (this.sessionId !== id) {
          if (this.takeoverTimer === timer) {
            clearInterval(timer)
            this.takeoverTimer = null
          }
          removeFile(request)
          removeFile(ack)
          return
        }
        try {
          const selection = this.ctx.get('agentDefaultModel')?.currentSelection?.()
          const preset = await this.composePreset(this.cachedSessionInfo(id)?.agentPreset ?? '')
          const handle = await this.ctx.agents.resume({
            resumeSessionId: id,
            agentOptions: selection ? { ...selection } : undefined,
            ...(preset === undefined ? {} : { setup: preset.setup }),
          })
          if (this.sessionId !== id) {
            // 轮询期间已经切到别的会话：把刚拿到的写句柄还回去
            try {
              await handle?.dispose?.()
            } catch {}
            return
          }
          clearInterval(timer)
          this.takeoverTimer = null
          removeFile(request)
          removeFile(ack)
          this.stopObserving()
          this.handle = handle
          this.agent = handle.agent
          this.session = this.agent.session
          this.owner = true
          if (preset !== undefined) this.agentPreset = preset.id
          this.setFooterNotice('已获取会话所有权，开始发送消息', 'accent')
          this.flushQueue()
          this.requestRender()
        } catch (error) {
          const message = describeError(error)
          if (!/already owned by an active write handle/.test(message)) {
            if (this.takeoverTimer === timer) {
              clearInterval(timer)
              this.takeoverTimer = null
            }
            removeFile(request)
            this.push('error', `获取会话所有权失败：${message}`)
            this.requestRender()
            return
          }
          const state = readJson(ack)?.status ?? ''
          if (state !== noticed) {
            noticed = state
            if (state === 'waiting') {
              this.setFooterNotice('占用者正在收尾当前回合，结束后会让出会话…')
              this.requestRender()
            } else if (state === 'needs-ui') {
              this.setFooterNotice('占用者不能自动让出：在占用窗口里切走该会话，或关掉它之后会自动获取所有权', 'warn')
              this.requestRender()
            }
          } else if (state === '' && noticed !== 'silent' && Date.now() - startedAt > 5000) {
            noticed = 'silent'
            this.setFooterNotice('占用者还没响应交接请求：若占用者是 App，需要在 desktop profile 启用 dsh-tui-ink 的 peer 协作（role: peer）；否则等它关闭窗口后会自动获取所有权', 'warn')
            this.requestRender()
          }
        }
      })()
    }
    timer = setInterval(attempt, 150)
    this.takeoverTimer = timer
    attempt()
  }

  /** 停止获取所有权轮询并清掉这次会话的交接文件。 */
  stopTakeover(id = this.sessionId) {
    if (this.takeoverTimer !== null) clearInterval(this.takeoverTimer)
    this.takeoverTimer = null
    if (id !== null && id !== undefined) {
      const home = this.dshHome()
      removeFile(requestPath(home, id))
      removeFile(ackPath(home, id))
    }
  }

  /** 拿到会话所有权后把排队消息按顺序发出去。 */
  flushQueue() {
    const queued = this.pendingQueue.splice(0)
    for (const text of queued) void this.deliver(text)
  }

  /** 退出/让出时清掉交接痕迹。 */
  clearHandoff() {
    if (this.sessionId !== null) {
      const home = this.dshHome()
      removeFile(requestPath(home, this.sessionId))
      removeFile(ackPath(home, this.sessionId))
      removeFile(appAckPath(home, this.sessionId))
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
  /** 当前可用的本地命令（按 profile 能力过滤，比如没启用 preset 时隐藏 /mode）。 */
  availableCommands() {
    return LOCAL_COMMANDS.filter((command) => {
      if (command.requires === undefined) return true
      const service = this.ctx.get(command.requires)
      if (command.requires === 'agentPresets') return typeof service?.list === 'function'
      return service !== undefined
    })
  }

  /** 裸 `/` 菜单里优先展示的常用命令。 */
  primaryCommands() {
    return new Set(this.availableCommands().filter((command) => command.primary === true).map((command) => command.name))
  }

  /** /help 面板：按分组排成对齐的两列（命令 + 说明），按当前宽度折行。 */
  helpLines(width) {
    const out = [`${th.title('命令')}${this.buildLabel ? `  ${th.faint(`build ${this.buildLabel}`)}` : ''}`]
    const groups = new Map()
    for (const command of this.availableCommands()) {
      const list = groups.get(command.group) ?? []
      list.push(command)
      groups.set(command.group, list)
    }
    for (const [group, list] of groups) {
      const items = list.map((command) => `${th.accent(`/${command.name}`)} ${th.muted(command.description)}`)
      const indent = `  ${th.faint(group)}  `
      const contIndent = ' '.repeat(8)
      const contentWidth = Math.max(12, width - 8) // 减去 "  会话  " 这 8 格缩进
      const lines = []
      let current = ''
      let currentWidth = 0
      for (const item of items) {
        const itemWidth = visibleWidth(item)
        if (current !== '' && currentWidth + 2 + itemWidth > contentWidth) {
          lines.push(current)
          current = item
          currentWidth = itemWidth
        } else {
          if (current !== '') {
            current += '  '
            currentWidth += 2
          }
          current += item
          currentWidth += itemWidth
        }
      }
      if (current !== '') lines.push(current)
      lines.forEach((line, index) => out.push(`${index === 0 ? indent : contIndent}${line}`))
    }
    out.push(`  ${th.faint('提示')}  ${th.muted('/ 打开命令菜单 · @ 引用文件 · 直接输入发送 · Esc 清空输入')}`)
    out.push(`  ${th.faint('按键')}  ${th.muted('Ctrl+O 展开/收起思考过程 · PgUp/PgDn 滚动转录 · ↑/↓ 编辑输入')}`)
    return out
  }

  autocompleteCommands() {
    const commands = this.availableCommands().map((command) => ({ name: command.name, description: command.description }))
    const seen = new Set(commands.map((command) => command.name))
    // 宿主命令与技能排在本地命令之后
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
    if (matchesKey(data, 'ctrl+o')) {
      // 展开/收起最近一个 turn 的「思考过程」
      const state = this.turnStates[this.turnStates.length - 1]
      if (state !== undefined) this.toggleTurnProcess(state)
      return true
    }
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
      if (this.scrollTop < this.maxScrollTop) {
        this.scrollToBottom()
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
      content: content.map((line, index) => `${index === 0 ? th.accent('❯') : ' '} ${line}`),
      autocomplete,
    }
  }

  /** `/` / `@` 补全菜单的浮层：像 modal 一样带边框，宽度与输入卡片一致。 */
  autoModalRows(lines, cols) {
    const width = Math.max(8, cols - 1)
    const inner = width - 4
    const padTo = (text) => {
      const clipped = truncateAnsi(text, inner)
      return `${clipped}${' '.repeat(Math.max(0, inner - visibleWidth(clipped)))}`
    }
    const raw = this.editor !== null ? this.editor.getText() : this.input
    const trimmed = raw.trimStart()
    const label = trimmed.startsWith('/') ? '命令' : trimmed.includes('@') ? '文件' : '补全'
    const labelWidth = visibleWidth(label)
    const top = ` ${th.border('╭─')} ${th.accentBold(label)} ${th.border(`${'─'.repeat(Math.max(0, cols - 6 - labelWidth))}╮`)}`
    const out = [top]
    for (const line of lines) out.push(` ${th.border('│')} ${padTo(line)} ${th.border('│')}`)
    out.push(` ${th.border(`╰${'─'.repeat(Math.max(0, cols - 3))}╯`)}`)
    return out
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
        this.scrollBy(1)
        return
      case 'down':
        this.clearSelection()
        if (this.input.includes('\n')) {
          this.moveCursorLine(1)
          return
        }
        this.scrollBy(-1)
        return
      case 'pageup':
        this.scrollBy(10)
        return
      case 'pagedown':
        this.scrollBy(-10)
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

  /** 滚到底部并继续跟随新内容。 */
  scrollToBottom() {
    this.followBottom = true
    this.scrollTop = this.maxScrollTop
  }

  /** 清空滚动/吸顶状态（切换会话、/clear 时）。 */
  resetScroll() {
    this.scrollTop = 0
    this.followBottom = true
    this.maxScrollTop = 0
    this.affix = { active: 0, lastActive: -1, takeoverDrop: 0, height: 0, needsAnchor: true }
  }

  /** 上下滚动转录（正数=往上看）。 */
  scrollBy(delta) {
    if (delta > 0) {
      this.followBottom = false
      this.scrollTop = Math.max(0, this.scrollTop - delta)
    } else if (delta < 0) {
      this.scrollTop = Math.min(this.maxScrollTop, this.scrollTop - delta)
      if (this.scrollTop >= this.maxScrollTop) this.followBottom = true
    }
    if (process.env.DSH_TUI_INK_DEBUG === '1') {
      try {
        appendFileSync('/tmp/dsh-tui-ink-scroll.log', `${Date.now()} delta=${delta} scrollTop=${this.scrollTop} max=${this.maxScrollTop} body=${this.lastBodyRows}\n`)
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
    const overflow = this.entries.length - MAX_ENTRIES
    if (overflow <= 0) return
    this.entries.splice(0, overflow)
    this.setFooterNotice(
      `已省略较早的 ${overflow} 条消息（内存上限 ${MAX_ENTRIES}）`,
      'warn',
      12000,
    )
  }

  /**
   * 组装一帧（纯函数式：只依赖当前状态与尺寸），供两种宿主共用。
   * @param cols - 终端列数。
   * @param rows - 终端行数。
   * @returns lines（每行文本）与光标位置（0 起，modal 打开时为 null）。
   */
  renderFrame(cols, rows) {
    this.lastCols = cols
    this.lastRows = rows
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
    const cardHeight = this.modal === null ? inputBlock.rows.length : modalLines.length
    // 卡片：头 1 + 状态 1 + 间距 1 + 上框 1 + 输入 N + 下框 1 + 页脚 1；朴素版少两条框
    const bodyRows = Math.max(1, rows - cardHeight - (card ? 6 : 4))
    this.lastBodyRows = bodyRows
    const layout = this.bodyLayout(cols)
    const body = layout.lines
    const affix = this.affix

    // ── affix-prompt：当前用户消息「剥落式吸顶」（对照 pi-affix-prompt 的状态机） ──
    // scrollTop 是绝对值（0 = body 最上面）；followBottom 时随新内容贴底。
    let viewportHeight = Math.max(0, bodyRows - affix.height)
    let maxScrollTop = Math.max(0, body.length - viewportHeight)
    this.maxScrollTop = maxScrollTop
    if (this.followBottom) this.scrollTop = maxScrollTop
    this.scrollTop = Math.min(Math.max(this.scrollTop, 0), maxScrollTop)

    // 冷启动/切会话/重载后的首次派生：直接锚定到「最后一条 start <= scrollTop 的用户消息」，
    // 否则状态机会每帧只前进一条，旧历史用户消息会在顶部吸顶条里逐条闪过去。
    // 注意：恢复/加载期间的帧里还没有用户消息（spans 为空）时不能把这次锚定机会耗掉，
    // 否则等历史重放完就用不上了，之后每按一次键/每帧都会让 active 往前挪一条（顶部吸顶轮换）。
    if (affix.needsAnchor) {
      if (layout.userSpans.length > 0) {
        affix.active = anchorAffixActive(this.scrollTop, layout.userSpans)
        affix.lastActive = affix.active
        affix.needsAnchor = false
      } else if (affix.lastActive !== 0) {
        affix.active = 0
        affix.lastActive = 0
      }
    }
    const target = deriveAffixTarget(
      this.scrollTop,
      viewportHeight,
      affix.height,
      layout.userSpans,
      affix.active,
      affix.takeoverDrop,
      0,
    )
    const switched = target.active !== affix.lastActive
    affix.active = target.active
    if (switched) {
      // 切换帧 pin 高度跳变：同帧 scroll 补偿，内容位置连续
      const delta = target.height - affix.height
      if (delta !== 0) this.scrollTop += delta
      if (target.active > affix.lastActive && target.active >= 2) affix.takeoverDrop = affix.height
      affix.lastActive = target.active
    }
    const pinHeight = Math.max(0, Math.min(target.height, bodyRows))
    affix.height = pinHeight
    viewportHeight = Math.max(0, bodyRows - pinHeight)
    maxScrollTop = Math.max(0, body.length - viewportHeight)
    this.maxScrollTop = maxScrollTop
    if (this.followBottom) this.scrollTop = maxScrollTop
    this.scrollTop = Math.min(Math.max(this.scrollTop, 0), maxScrollTop)

    const span = target.active >= 1 ? layout.userSpans[target.active - 1] : undefined
    const pin =
      span === undefined || pinHeight === 0
        ? []
        : body.slice(span.start, Math.min(span.end, span.start + pinHeight))
    let window
    if (this.entries.length === 0 && !this.whale.active && !this.restoring) {
      // 空会话：显示欢迎卡片（鲸鱼动画播放期间让位给 splash；/reload 恢复中不显示）
      window = this.welcomeWindow(cols, bodyRows)
    } else {
      window = [...pin, ...body.slice(this.scrollTop, this.scrollTop + Math.max(0, bodyRows - pin.length))]
      if (pin.length === 0) while (window.length < bodyRows) window.unshift('')
      while (window.length < bodyRows) window.push('')
    }
    this.paintWhale(window, bodyRows, cols)

    // 点击命中：把 body 本地行号映射到屏幕行（标题行下面 = body 第 0 行）
    this.turnHeaderHits = new Map()
    if (!(this.entries.length === 0 && !this.whale.active && !this.restoring)) {
      const slice = body.slice(this.scrollTop, this.scrollTop + Math.max(0, bodyRows - pin.length))
      const padTop = pin.length === 0 ? Math.max(0, bodyRows - slice.length) : 0
      const base = 1 + pin.length + padTop
      for (const hit of layout.turnHits ?? []) {
        const pos = hit.index - this.scrollTop
        if (pos >= 0 && pos < slice.length) this.turnHeaderHits.set(base + pos, hit.state)
      }
    }

    // 正文区与下面「分支 · 模型 · 目录」状态行之间空一行，别贴太紧
    const lines = [this.headerText(cols), ...window, '', this.statusLine(cols)]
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

    // `/` 或 `@` 的补全菜单像 modal 一样浮在输入框上方：覆盖正文区底部若干行，不改变正文布局（不会晃）
    const autoHeight = this.modal === null ? Math.min(autoRows.length, Math.max(0, bodyRows - 2)) : 0
    if (autoHeight > 0) {
      const menu = this.autoModalRows(autoRows.slice(0, autoHeight), cols)
      const start = bodyRows + 1 - menu.length
      for (let i = 0; i < menu.length; i++) {
        const at = start + i
        if (at >= 0 && at < lines.length) lines[at] = menu[i]
      }
    }

    const clipped = lines.slice(0, rows)
    // 行首 " │ ❯ " 是 5 格 / " ❯ " 是 3 格；行索引 = 上方固定行 + 输入框内行号
    const cursor =
      this.modal === null && this.editor === null
        ? {
            row: (card ? 4 : 3) + bodyRows + inputBlock.cursorRow,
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

  /** 顶栏：对话名称 · 对话模式（agent preset）· 权限模式 ·（仅运行时）转圈动画。 */
  headerText(cols = 120) {
    const title =
      this.sessionTitle !== ''
        ? this.sessionTitle
        : this.sessionId !== null
          ? `会话 ${shortId(this.sessionId)}`
          : '新对话'
    const permTone =
      this.permissionPreset === 'danger-full-access'
        ? 'warn'
        : this.permissionPreset === 'workspace-write'
          ? 'accent'
          : 'muted'
    const parts = [th.chip(this.presetLabel(), 'accent'), th.chip(this.permissionLabel(), permTone)]
    if (this.planActive) parts.push(th.chip('计划模式', 'warn'))
    const suffix = ` ${th.faint('·')} ${parts.join(' ')}`
    const spin = this.status === 'running' ? ` ${th.warn(spinnerChar(this.spinnerFrame))}` : ''
    const room = Math.max(8, cols - visibleWidth(suffix) - visibleWidth(spin) - 3)
    return ` ${th.title(truncateText(title, room))}${suffix}${spin}`
  }

  /** agent preset 的显示名（标准模式 / 聊天模式 / 创造模式 …）。 */
  presetLabel() {
    if (this.agentPreset === '') return '默认模式'
    return this.presetLabelOf(this.agentPreset)
  }

  /** 权限模式显示名（仅可查看 / 工作区内修改 / 完全权限）。 */
  permissionLabel() {
    const labels = { 'read-only': '仅可查看', 'workspace-write': '工作区内修改', 'danger-full-access': '完全权限' }
    return labels[this.permissionPreset] ?? (this.permissionPreset !== '' ? this.permissionPreset : '权限未知')
  }

  footerText(cols) {
    const key = (text) => th.accent(text)
    const join = (...parts) => parts.join(th.faint(' · '))
    if (this.modal !== null) {
      return ` ${
        this.modal.type === 'approval'
          ? join(`${key('y')} 允许`, `${key('n')} 拒绝`, `${key('Esc')} 取消`)
          : join(`${key('Enter')} 提交`, `${key('Esc')} 跳过`)
      }`
    }
    if (this.selectionRange() !== null) {
      return ` ${join(`${key('Ctrl+C')} 复制`, `${key('Shift+←/→')} 扩选`, `${key('Esc')} 取消`)}`
    }
    // 输入框下方是「状态 + 统计」：短状态提示（8s）在最前，后面才是排队/观测态与各类统计。
    // 放不下的项直接省略（而不是把整行截断到某个数字中间）。
    const items = []
    const notice = this.footerNotice !== null && Date.now() < this.footerNotice.until ? this.footerNotice : null
    if (notice !== null) {
      const painter =
        notice.tone === 'warn'
          ? th.warn
          : notice.tone === 'err'
            ? th.err
            : notice.tone === 'accent'
              ? th.accent
              : th.muted
      items.push(painter(notice.text))
    }
    // 用 BMP 几何符号（文本呈现）代替 emoji：👁/🕐 会被各家终端换成不同的 emoji 字体（彩色/单色/双宽不一）
    if (this.pendingQueue.length > 0) items.push(th.warn(`◷ 排队 ${this.pendingQueue.length}`))
    if (this.observing) items.push(th.accent('◉ 观测中'))
    if (this.scrollTop < this.maxScrollTop) {
      items.push(th.warn(`已上翻 ${Math.max(0, this.maxScrollTop - this.scrollTop)} 行`))
    }
    const context = this.contextInfo()
    if (context !== null) {
      const percent = Math.round((context.used / context.window) * 100)
      const plain = `ctx ${formatTokens(context.used)}/${formatTokens(context.window)} ${percent}%`
      const tone = percent >= 85 ? th.err : percent >= 60 ? th.warn : th.ok
      items.push(tone(plain))
    }
    const stats = this.usageStats()
    if (stats.hit !== null) items.push(th.muted(`缓存命中 ${Math.round(stats.hit * 100)}%`))
    if (stats.input + stats.output > 0) {
      items.push(th.faint(`输入 ${formatTokens(stats.input)} · 输出 ${formatTokens(stats.output)}`))
    }
    const sep = th.faint('  ·  ')
    const kept = []
    let used = 0
    for (const item of items) {
      const width = visibleWidth(item)
      if (kept.length === 0) {
        kept.push(truncateText(item, Math.max(1, cols - 1)))
        used = visibleWidth(kept[0])
        continue
      }
      if (used + 5 + width > cols - 1) continue
      kept.push(item)
      used += 5 + width
    }
    if (kept.length === 0) return ''
    return ` ${kept.join(sep)}`
  }

  /** 底栏顶部的短状态提示（如「已获取会话所有权…」）；几秒后自动回到统计行。 */
  setFooterNotice(text, tone = 'muted', ms = 8000) {
    if (typeof text !== 'string' || text === '') return
    this.footerNotice = { text, tone, until: Date.now() + ms }
    if (this.footerNoticeTimer !== null) clearTimeout(this.footerNoticeTimer)
    this.footerNoticeTimer = setTimeout(() => {
      this.footerNoticeTimer = null
      this.footerNotice = null
      this.requestRender()
    }, ms)
    this.footerNoticeTimer.unref?.()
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
      rows.push(`${index === 0 ? th.accent('❯') : ' '} ${shown}`)
      if (cursorHere) {
        cursorCol = Math.max(0, Math.min(avail, (lead === '' ? 0 : 1) + Math.max(0, cursorCells - offset)))
      }
    }
    return { rows, cursorRow: Math.min(cursorLine - start, maxRows - 1), cursorCol }
  }

  /** 卡片上下边框：左侧留一格，和正文的缩进对齐。 */
  cardBorder(cols, left, right) {
    const width = Math.max(6, cols - 1)
    return ` ${th.border(`${left}${'─'.repeat(width - 2)}${right}`)}`
  }

  /** 卡片内的一行：左右各留一格内边距，右侧补齐到边框。 */
  cardRow(content, cols) {
    const width = Math.max(8, cols - 1)
    const inner = width - 4
    const clipped = truncateAnsi(content, inner)
    const pad = ' '.repeat(Math.max(0, inner - visibleWidth(clipped)))
    return ` ${th.border('│')} ${clipped}${pad} ${th.border('│')}`
  }

  modalText() {
    const modal = this.modal
    if (modal.type === 'approval') {
      const request = modal.request
      const reason = request.displayReason?.zh ?? request.displayReason?.en ?? request.reason
      const head = `${th.warn('◆ 工具需要批准')}  ${th.accentBold(request.toolName ?? '')}${request.callId ? th.faint(` · ${request.callId}`) : ''}`
      const detail = reason ? `${th.faint('理由')}  ${th.muted(String(reason).slice(0, 160))}` : ' '
      return [head, detail]
    }
    const questions = modal.request.questions ?? []
    const question = questions[modal.index]
    if (question === undefined) return [' ']
    const head = `${th.accent('? 提问')}  ${th.title(question.header ?? question.question)}`
    const options = (question.options ?? [])
      .map((option, i) => `${th.accent(`${i + 1}.`)} ${th.muted(option.label)}`)
      .join('  ')
    const typed = modal.typed === '' ? th.faint('输入序号或自定义回答') : th.title(modal.typed)
    const lines = [head, th.muted(question.question)]
    if (options !== '') lines.push(options)
    lines.push(`${th.accent('›')} ${typed}`)
    return lines.length === 0 ? [' '] : lines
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
    if (kind === 6) setCellDimensions({ widthPx: width, heightPx: height })
    else if (kind === 4) {
      const { cols, rows } = this.term.size()
      if (cols > 0 && rows > 0) {
        setCellDimensions({ widthPx: Math.round(width / cols), heightPx: Math.round(height / rows) })
      }
    }
    this.whale.cache = { index: -1, cols: 0, rows: 0, lines: [] }
    this.whaleBitmapCache = { index: -1, cols: 0, bodyRows: 0, placement: null }
    // 尺寸一变，正在播的帧会跳一下；从头再播一次就看不出来
    if (this.whale.active) this.whale.play()
    this.requestRender()
  }

  whaleBitmapEnabled() {
    if (process.env.DSH_TUI_INK_WHALE_BITMAP === '0') return false
    return this.host?.kind === 'pi' && whaleBitmapSupported()
  }

  /** 把当前帧按可用空间等比缩放后贴到空白行上：有内容的地方不覆盖，效果是背景水印。 */
  paintWhale(window, bodyRows, cols) {
    if (!this.whale.active) return
    if (this.whaleBitmapEnabled()) {
      const index = this.whale.index()
      if (index < 0) return
      const cache = this.whaleBitmapCache
      let placement = cache.placement
      if (cache.index !== index || cache.cols !== cols || cache.bodyRows !== bodyRows) {
        placement = buildWhaleBitmapPlacement(index, cols, bodyRows)
        this.whaleBitmapCache = { index, cols, bodyRows, placement }
      }
      if (placement === null) {
        this.paintWhaleBraille(window, bodyRows, cols)
        return
      }
      const top = Math.max(0, Math.floor((bodyRows - placement.rows) / 2))
      const left = Math.max(0, Math.floor((cols - placement.columns) / 2))
      for (let i = 0; i < placement.lines.length; i++) {
        const row = top + i
        if (row < 0 || row >= bodyRows) continue
        if (window[row] !== '' && !this.whaleSplash) continue
        const line = placement.lines[i]
        window[row] = i === 0 ? ' '.repeat(left) + line : ' '.repeat(left)
      }
      return
    }
    this.paintWhaleBraille(window, bodyRows, cols)
  }

  paintWhaleBraille(window, bodyRows, cols) {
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
      window[row] = ' '.repeat(left) + th.faint(art[i])
    }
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

  /** 累计一轮 usage（未缓存输入 / 输出 / 缓存读 / 缓存写），用于底部统计。 */
  addUsage(usage) {
    if (usage === undefined || usage === null) return
    this.usage.input += usage.inputTokens ?? 0
    this.usage.output += usage.outputTokens ?? 0
    this.usage.cacheRead += usage.cacheReadTokens ?? 0
    this.usage.cacheWrite += usage.cacheWriteTokens ?? 0
  }

  /** 累计 token 统计与缓存命中率（缓存读 ÷（输入 + 缓存读 + 缓存写），参照 DSH 统计口径）。 */
  usageStats() {
    const input = this.usage.input ?? 0
    const output = this.usage.output ?? 0
    const cacheRead = this.usage.cacheRead ?? 0
    const cacheWrite = this.usage.cacheWrite ?? 0
    const promptTotal = input + cacheRead + cacheWrite
    return {
      input,
      output,
      cacheRead,
      cacheWrite,
      hit: promptTotal > 0 ? cacheRead / promptTotal : null,
    }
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
  /** 输入框上方的状态行：上下文占用 · 分支 · 模型 · 排队/观测 · 工作目录。 */
  statusLine(cols) {
    const cwd = this.currentCwd()
    const name = cwd.split('/').filter((part) => part !== '').pop() ?? cwd
    const items = []
    const add = (text, plain, priority) => items.push({ text, plain, priority })
    if (this.git !== null) {
      const plain = `${this.git.branch}${this.git.dirty ? '*' : ''}`
      add(th.accent(plain), plain, 2)
    }
    if (this.modelLabel !== '') add(th.model(this.modelLabel), this.modelLabel, 3)
    if (name !== '') add(th.faint(name), name, 4)
    const sep = th.faint('  ·  ')
    const sepWidth = 5
    const widthOf = (list) =>
      list.reduce((sum, item) => sum + visibleWidth(item.plain), 0) + Math.max(0, list.length - 1) * sepWidth
    let list = items
    while (list.length > 1 && widthOf(list) > cols - 1) {
      const lowest = list.reduce((a, b) => (b.priority > a.priority ? b : a))
      list = list.filter((item) => item !== lowest)
    }
    return ` ${list.map((item) => item.text).join(sep)}`
  }

  /** 空会话欢迎卡片（居中显示在正文区）。 */
  welcomeLines(cols) {
    const W = Math.max(28, Math.min(cols - 2, 72))
    const inner = W - 4
    const padTo = (text) => {
      const clipped = truncateAnsi(text, inner)
      return `${clipped}${' '.repeat(Math.max(0, inner - visibleWidth(clipped)))}`
    }
    const row = (text) => `${th.border('│')} ${padTo(text)} ${th.border('│')}`
    const cwd = this.currentCwd()
    const branch = this.git !== null ? `${this.git.branch}${this.git.dirty ? '*' : ''}` : '—'
    const rows = [
      `${th.title('dsh-tui-ink')}  ${th.faint('DeepSeek Harness')}${this.buildLabel ? `  ${th.faint(`build ${this.buildLabel}`)}` : ''}`,
      '',
      `${th.faint('目录')}  ${th.muted(cwd)}`,
      `${th.faint('模型')}  ${th.muted(this.modelLabel || '（未选择）')}`,
      `${th.faint('分支')}  ${th.muted(branch)}`,
      '',
      `${th.accent('/resume')} ${th.muted('继续最近的会话')}   ${th.accent('/new')} ${th.muted('新建会话')}`,
      `${th.accent('/help')} ${th.muted('查看全部命令')}   ${th.accent('@')} ${th.muted('引用文件')}   ${th.accent('/')} ${th.muted('命令菜单')}`,
    ]
    const lines = [th.border(`╭${'─'.repeat(W - 2)}╮`)]
    for (const text of rows) lines.push(row(text))
    lines.push(th.border(`╰${'─'.repeat(W - 2)}╯`))
    return lines
  }

  /** 把欢迎卡片垂直居中放进正文区。 */
  welcomeWindow(cols, bodyRows) {
    const lines = this.welcomeLines(cols)
    if (lines.length >= bodyRows) return lines.slice(0, bodyRows)
    const top = Math.floor((bodyRows - lines.length) / 2)
    return [...new Array(top).fill(''), ...lines, ...new Array(bodyRows - lines.length - top).fill('')]
  }

  // ── 思考过程（turn process）：对齐 App 的 TurnProcessNodeView / ChatGroupSeat 两层 ──
  /** 清掉切会话/重放时的思考过程跟踪状态。 */
  resetProcessState() {
    this.turnStates = []
    this.currentTurnState = null
    this.currentGroup = null
    this.currentTurn = null
    this.toolEntries = new Map()
    this.toolOpen = undefined
    this.turnStartedAt = 0
    this.turnHeaderHits = new Map()
  }

  beginTurn(data, time) {
    this.turnStartedAt = Number.isFinite(time) ? time : 0
    this.currentTurn = data?.turn ?? null
    this.currentTurnState = null
    this.currentGroup = null
  }

  endTurn(time, reason) {
    const state = this.currentTurnState
    if (state !== null && !state.closed) {
      state.closed = true
      state.endedAt = Number.isFinite(time) ? time : Date.now()
      state.reason = reason?.kind ?? null
    }
    this.currentGroup = null
    this.currentTurnState = null
    this.turnStartedAt = 0
    const kind = reason?.kind
    // 有过程块时，完成/中断/取消由 turn header（已完成，用时… / 已停止）表达，不再推 info；
    // 错误仍要 push 详情，其它未知结束原因保留旧文案。
    if (state !== null && state.groups.length > 0 && (kind === 'completed' || kind === 'interrupted' || kind === 'aborted')) {
      return
    }
    this.pushTurnEnd(reason)
  }

  /** 懒创建 turn 的 process 状态（出现 reasoning / 工具才建，避免插到 user/message 之前）。 */
  ensureTurnState(turn, time) {
    if (this.currentTurnState !== null && this.currentTurnState.turn === turn) return this.currentTurnState
    const state = {
      turn: turn ?? null,
      startedAt: this.turnStartedAt || (Number.isFinite(time) ? time : Date.now()),
      endedAt: null,
      reason: null,
      closed: false,
      open: false,
      header: null,
      groups: [],
    }
    this.turnStates.push(state)
    this.currentTurnState = state
    this.currentGroup = null
    return state
  }

  /** 一个过程组 = reply / 用户输入之间的一段工具循环（对齐 App process-groups 的 flush 边界）。 */
  ensureGroup(turn, time) {
    const state = this.ensureTurnState(turn, time)
    if (this.currentGroup !== null && this.currentGroup._state === state) return this.currentGroup
    const group = { kind: 'process-group', turn: state.turn, members: [], _state: state }
    state.groups.push(group)
    if (state.header === null) state.header = group
    this.entries.push(group)
    this.trimEntries()
    this.currentGroup = group
    return group
  }

  /** reply / 用户输入 / turn 结束把当前过程组切开。 */
  flushGroup() {
    this.currentGroup = null
  }

  noteReasoning(turn, time, text) {
    if (typeof text !== 'string' || text === '') return
    const group = this.ensureGroup(turn, time)
    const last = group.members[group.members.length - 1]
    if (last !== undefined && last.type === 'reasoning') last.text = text
    else group.members.push({ type: 'reasoning', text })
  }

  noteToolCall(turn, time, data) {
    const group = this.ensureGroup(turn, time)
    const name = data.name ?? 'tool'
    const args = formatArguments(data.arguments)
    const item = {
      kind: 'tool',
      callId: data.callId,
      toolName: name,
      toolArgs: args,
      toolStatus: 'running',
      startedAt: Number.isFinite(time) ? time : undefined,
      text: `${name} ${args}`.trim(),
    }
    group.members.push(item)
    if (data.callId !== undefined) this.toolEntries.set(data.callId, item)
  }

  noteToolResult(data, time) {
    const callId = data.message?.toolCallId ?? data.message?.source?.callId ?? data.callId
    const item = callId === undefined ? undefined : this.toolEntries.get(callId)
    if (item === undefined) return
    this.toolEntries.delete(callId)
    item.kind = 'tool-done'
    item.toolStatus = data.error ? 'failed' : 'done'
    if (Number.isFinite(time) && Number.isFinite(item.startedAt)) {
      item.duration = Math.max(0, time - item.startedAt)
    }
    if (data.error) item.toolError = String(data.error?.message ?? data.error ?? '').slice(0, 160)
  }

  /** 一个过程组里的工具类别计数（App processActivity 口径：按次数降序，并列按首次出现）。 */
  groupCounts(group) {
    const counts = new Map()
    const first = new Map()
    let at = 0
    for (const member of group.members) {
      if (member.type === 'reasoning') continue
      const cat = processCategory(member.toolName)
      if (!counts.has(cat)) first.set(cat, at++)
      counts.set(cat, (counts.get(cat) ?? 0) + 1)
    }
    return [...counts.entries()]
      .map(([kind, count]) => ({ kind, count }))
      .sort((a, b) => b.count - a.count || first.get(a.kind) - first.get(b.kind))
  }

  /** 已完成过程组的标题（照 App processTitle：前 3 类；2 类用「并」并省重复「已」；>3 加「等」）。 */
  groupSummaryText(group) {
    const counts = this.groupCounts(group)
    const labels = counts.slice(0, 3).map(({ kind }) => PROCESS_DONE_LABEL[kind] ?? PROCESS_DONE_LABEL.tools)
    if (labels.length === 0) return PROCESS_DONE_LABEL.thinking
    if (labels.length === 1) return labels[0]
    const cont = (label) => label.charAt(0).toLowerCase() + label.slice(1)
    if (labels.length === 2) {
      const shared = labels[0].startsWith('已') && labels[1].startsWith('已')
      return `${labels[0]}并${cont(shared ? labels[1].slice(1) : labels[1])}`
    }
    const title = [labels[0], ...labels.slice(1).map(cont)].join('，')
    return counts.length > 3 ? `${title}等` : title
  }

  /** 进行中过程组的标题：有 running 工具 → 正在…；否则「已读……，正在思考下一步」/ 正在分析请求。 */
  groupLiveText(group) {
    const running = [...group.members]
      .reverse()
      .find((member) => member.type !== 'reasoning' && member.toolStatus === 'running')
    if (running !== undefined) {
      const base = PROCESS_LIVE_LABEL[processCategory(running.toolName)] ?? PROCESS_LIVE_LABEL.tools
      return running.toolArgs ? `${base} · ${running.toolArgs}` : base
    }
    if (group.members.some((member) => member.type !== 'reasoning')) {
      return `${this.groupSummaryText(group)}，正在思考下一步`
    }
    return PROCESS_LIVE_LABEL.thinking
  }

  /** 展开时的过程成员：reasoning 全文 + 工具行。 */
  groupMemberLines(group, cols) {
    const out = []
    for (const member of group.members) {
      if (member.type === 'reasoning') {
        if (typeof member.text !== 'string' || member.text === '') continue
        const wrapped = wrapText(member.text, Math.max(8, cols - 5))
        out.push(`   ${th.faint(`✻ 思考 ${member.text.length} 字`)}`)
        for (const line of wrapped) out.push(`   ${th.faint(line)}`)
      } else {
        out.push(`  ${this.toolRow(member, Math.max(8, cols - 2))}`)
      }
    }
    return out
  }

  turnHeaderText(state) {
    if (state.reason === 'aborted' || state.reason === 'interrupted') return '已停止'
    if (state.reason === 'error') return '处理失败'
    if (Number.isFinite(state.startedAt) && Number.isFinite(state.endedAt)) {
      return `已完成，用时 ${formatRunDuration(Math.max(1000, state.endedAt - state.startedAt))}`
    }
    return '已完成'
  }

  /** 展开/收起某 turn 的思考过程；已结束的展开时别让 followBottom 把 header 滚出屏幕。 */
  toggleTurnProcess(state) {
    if (state === undefined || state === null) return
    state.open = !state.open
    if (state.closed) {
      if (state.open) this.followBottom = false
      else this.followBottom = true
    }
    this.requestRender()
  }

  /**
   * 一个过程组的行：turn 结束后折叠成「已完成，用时…」一行（Ctrl+O / 点击展开）；
   * 运行中显示实时活动标题 + 最近几行过程（封顶，跟底）。
   * @returns {{ lines: string[], click: number | null }} click = 可点击切换的本地行号
   */
  turnProcessLines(group, cols) {
    const state = group._state
    const isHeader = state.header === group
    const lastGroup = state.groups[state.groups.length - 1]
    const out = []
    let click = null
    const push = (line, clickable = false) => {
      if (clickable && click === null) click = out.length
      out.push(line)
    }
    if (state.closed) {
      if (!state.open) {
        if (isHeader) push(` ${th.muted('▸')} ${th.muted(this.turnHeaderText(state))}`, true)
        return { lines: out, click }
      }
      if (isHeader) push(` ${th.muted('▾')} ${th.muted(this.turnHeaderText(state))}`, true)
      push(`   ${th.faint(this.groupSummaryText(group))}`)
      for (const line of this.groupMemberLines(group, cols)) out.push(line)
      return { lines: out, click }
    }
    // 运行中：最新一组显示「正在…」标题 + 封顶的最近过程行；之前的组只留一行摘要
    const spinner = spinnerChar(this.spinnerFrame)
    if (state.open) {
      if (group === lastGroup) {
        push(` ${th.warn(spinner)} ${th.muted(this.groupLiveText(group))}`, true)
      } else {
        push(`   ${th.faint(this.groupSummaryText(group))}`)
      }
      for (const line of this.groupMemberLines(group, cols)) out.push(line)
      return { lines: out, click }
    }
    if (group === lastGroup) {
      push(` ${th.warn(spinner)} ${th.muted(this.groupLiveText(group))}`, true)
      const lines = this.groupMemberLines(group, cols)
      const shown = lines.slice(-PROCESS_PREVIEW_ROWS)
      if (lines.length > shown.length) out.push(`   ${th.faint('…')}`)
      out.push(...shown)
    } else {
      push(`   ${th.faint(this.groupSummaryText(group))}`)
    }
    return { lines: out, click }
  }

  /** 转录正文 + 每条用户消息占用的行区间（吸顶用）。 */
  bodyLayout(cols) {
    return buildBodyLayout(
      this.entries,
      cols,
      {
        turnProcessLines: (entry, c) => this.turnProcessLines(entry, c),
        toolRow: (entry, c) => this.toolRow(entry, c),
        spinnerFrame: this.spinnerFrame,
      },
      this.bodyLayoutSliceCache,
    )
  }

  /** 一条工具调用行：状态图标 + 工具名 + 参数 + 耗时（/错误摘要）。 */
  toolRow(entry, cols) {
    return toolRowLine(entry, cols, th.warn(spinnerChar(this.spinnerFrame)))
  }

  bodyLines(cols) {
    return this.bodyLayout(cols).lines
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

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`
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

/** assistant/message 里的 reasoning 块（目前只用于折叠的思考过程块）。 */
function extractReasoning(message) {
  const content = message?.content
  if (!Array.isArray(content)) return ''
  return content
    .filter((block) => block?.type === 'reasoning' && typeof block.text === 'string')
    .map((block) => block.text)
    .join('\n')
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
