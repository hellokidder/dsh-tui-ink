/**
 * 无 TTY 预览：直接驱动 InkApp，把每一帧的字符行打印出来。
 *
 *   node dev/preview.mjs
 *
 * 它用假 ctx + 假 Terminal 跑完「输入 → 流式 → 工具卡 → 审批 → 提问 → 结束」，
 * 所以不需要终端、不需要 API key、也不会碰你的会话。
 */
import { InkApp } from '../src/app.js'
import { parseKey } from '../src/term.js'

const ANSI = /\x1b\[[0-9;?]*[A-Za-z]/g
const strip = (line) => line.replace(/\x1b\[7m(.*?)\x1b\[0m/g, '⟦$1⟧').replace(ANSI, '')
const RULE = '─'.repeat(76)

const handlers = new Map()
const services = {
  agentDefaultModel: {
    currentSelection: () => ({ provider: 'deepseek-official', model: 'deepseek-flash', reasoningEffort: 'high' }),
  },
  sessions: { flush: async () => true },
  tokenMeter: { contextPressure: () => ({ pressureTokens: 12345, contextWindow: 1048576 }) },
  appExit: (code) => console.log(`[preview] appExit(${code})`),
}

const fakeAgent = {
  session: { id: null },
  followup: (message) => console.log(`[preview] followup → ${message.content[0].text}`),
  cancel: () => console.log('[preview] cancel'),
}

const ctx = {
  get: (key) => services[key],
  on: (name, handler) => {
    const list = handlers.get(name) ?? []
    list.push(handler)
    handlers.set(name, list)
    return () => {}
  },
  agents: {
    create: async (options) => {
      fakeAgent.session.id = options.sessionId
      console.log(`[preview] agents.create(sessionId=${options.sessionId})`)
      return { agent: fakeAgent, dispose: async () => {} }
    },
    resume: async (options) => {
      fakeAgent.session.id = options.resumeSessionId
      console.log(`[preview] agents.resume(${options.resumeSessionId})`)
      return { agent: fakeAgent, dispose: async () => {} }
    },
  },
}

const emit = (name, ...args) => {
  let result
  for (const handler of handlers.get(name) ?? []) result = handler(...args)
  return result
}

const termSize = { cols: 76, rows: 20 }
const term = {
  start() {},
  stop() {},
  write() {},
  size: () => termSize,
}

const app = new InkApp(ctx, {}, { term })

const show = (title) => {
  app.paint()
  console.log(`\n${RULE}\n▶ ${title}\n${RULE}`)
  const lines = app.lastLines.map(strip)
  console.log(lines.join('\n'))
  console.log(RULE)
  if (lines.length !== termSize.rows) console.log(`!! 帧行数异常：${lines.length} ≠ ${termSize.rows}`)
}

const type = (text) => {
  for (const ch of text) app.handleKey({ type: 'text', text: ch })
}

await app.start()
await new Promise((resolve) => setTimeout(resolve, 300)) // 等 git 状态回调
// 把动画拨到 2s：预览里不想等 5.7 秒才看到完整形态
app.whale.startedAt = performance.now() - 2000
show('启动：鲸鱼跃起（拨到 2.0s 的一帧）')

type('你好，帮我看一下这个目录')
show('输入中（光标在行尾）')

await app.submit()
const sessionId = fakeAgent.session.id

emit('agent/assistant-stream', {
  agent: fakeAgent,
  frame: { type: 'chunk', chunk: { type: 'text-delta', text: '好的，我先看一眼目录结构。' } },
})
show('流式输出中')

emit(
  'session/event',
  { id: sessionId },
  { type: 'tool/call', data: { turn: 1, step: 1, callId: 'call_1', name: 'bash', arguments: '{"command":"ls -la"}' } },
)
show('工具调用卡')

emit(
  'session/event',
  { id: sessionId },
  { type: 'tool/result', data: { turn: 1, step: 1, message: { toolCallId: 'call_1', content: [{ type: 'text', text: 'ok' }] } } },
)
emit(
  'session/event',
  { id: sessionId },
  {
    type: 'assistant/message',
    data: {
      turn: 1,
      step: 1,
      message: { content: [{ type: 'text', text: '好的，我先看一眼目录结构。这里有 3 个目录。' }] },
      usage: { inputTokens: 1024, outputTokens: 96 },
    },
  },
)
show('回合结算（带 token 用量）')

const pendingApproval = emit(
  'approval/request',
  {
    agent: fakeAgent,
    toolName: 'bash',
    callId: 'call_2',
    displayReason: { zh: '需要执行 ls -la 来查看目录' },
    signal: new AbortController().signal,
  },
  () => Promise.resolve('unavailable'),
)
show('审批弹窗')
app.handleKey({ type: 'text', text: 'y' })
console.log(`[preview] 审批结果：${await pendingApproval}`)

const pendingQuestion = emit(
  'user-questions/request',
  {
    agent: fakeAgent,
    questions: [
      {
        id: 'q1',
        header: '选一个目录',
        question: '你想先看哪个？',
        options: [{ label: 'src' }, { label: 'docs' }, { label: 'tests' }],
      },
    ],
  },
  () => Promise.resolve({ answers: [] }),
)
app.handleKey({ type: 'text', text: '2' })
show('提问弹窗（已输入 2）')
app.handleKey({ type: 'enter' })
console.log(`[preview] 提问回答：${JSON.stringify(await pendingQuestion)}`)

emit('session/event', { id: sessionId }, { type: 'turn/end', data: { turn: 1, reason: { kind: 'completed' } } })
show('回合结束')

app.handleKey({ type: 'up' })
show('向上翻一屏历史（scroll=1）')

app.entries = []
await app.runCommand('/whale')
app.whale.startedAt = performance.now() - 3500
show('/whale 重播（播到 3.5s 的一帧，76 列）')

termSize.cols = 44
termSize.rows = 14
show('同一帧，44×14 的终端：等比缩小而不是裁切')

termSize.cols = 76
termSize.rows = 20

// 会话里有内容时也能播：/orca 会把正文盖上 5.7 秒
app.entries = [
  { kind: 'user', text: '帮我看一下这个目录' },
  { kind: 'assistant', text: '这是会话正文，/orca 播放期间会被鲸鱼暂时盖住，播完自动恢复。' },
]
await app.runCommand('/orca')
app.whale.startedAt = performance.now() - 2000
show('/orca：正文被盖上（Esc 可打断，播完自动恢复）')

termSize.cols = 120
termSize.rows = 32
app.entries = []
app.whale.play()
app.whale.startedAt = performance.now() - 2000
show('120 列终端：铺满可用宽度（114×25，放大走双线性）')

termSize.cols = 76
termSize.rows = 20

app.entries = []
await app.runCommand('/aspect')
show('/aspect：校准方块（当前 2.0，方块看起来应接近正方形）')

app.entries = []
await app.runCommand('/aspect 2.4')
show('/aspect 2.4：同样的 20 列宽，行数从 10 变 8 —— 鲸鱼也会跟着变宽')

// /resume：列会话 + 恢复并重放历史（先停掉鲸鱼，否则 splash 会盖住正文）
app.whale.stop()
app.whaleSplash = false
services.sessionQuery = {
  listSessions: async () => [
    {
      header: { id: 'session-aaa11111', createdAt: Date.now() - 3600_000, cwd: '/Users/edy/Documents/Kidder/BlackHole/dsh-tui-ink' },
      live: false,
      persisted: true,
    },
    {
      header: { id: 'session-bbb22222', createdAt: Date.now() - 7200_000, cwd: '/Users/edy/proj/other' },
      live: false,
      persisted: true,
    },
  ],
  readSession: async (id) => ({
    session: { id, cwd: '/Users/edy/Documents/Kidder/BlackHole/dsh-tui-ink' },
    events: [
      { type: 'user/message', data: { content: [{ type: 'text', text: '上次问的问题' }], source: { kind: 'user' } } },
      {
        type: 'assistant/message',
        data: {
          message: {
            content: [
              {
                type: 'text',
                text: '## 上次的回答\n\n结论是 **三个**：\n\n- `resume` 恢复会话\n- `reload` 热重载\n\n\`\`\`sh\n/reload\n\`\`\`\n',
              },
            ],
          },
          usage: { inputTokens: 900, outputTokens: 42 },
        },
      },
      { type: 'tool/call', data: { callId: 'c9', name: 'read', arguments: '{"path":"a.txt"}' } },
      { type: 'tool/result', data: { message: { toolCallId: 'c9', content: [] } } },
    ],
  }),
}

app.entries = []
app.input = '选中我这段文字'
app.cursor = app.input.length
app.handleKey({ type: 'ctrl', name: 'a' })
show('Ctrl+A 全选（⟦反显⟧；Ctrl+C 复制，Shift+←/→ 扩选）')
app.selection = null
app.entries = []

app.input = '第一行：粘贴进来的内容\n第二行\n第三行'
app.cursor = app.input.length
show('多行输入：卡片自动变高（粘贴不再自动发送）')
app.input = ''
app.cursor = 0

await app.runCommand('/resume')
app.handlePickerKey('\x1b')
show('/resume：列出最近会话')

app.entries = []
await app.runCommand('/resume 1')
show('/resume 1：恢复会话并重放历史（工具卡按 id 配对）')

// CSI 解析：设备回报不能被当成按键
console.log(`[preview] CSI 6;39;15t → ${JSON.stringify(parseKey('\x1b[6;39;15t'))}`)
console.log(`[preview] 普通字符 a → ${JSON.stringify(parseKey('a'))}`)

// 自动测量：终端回 CSI 6;h;w t（字符格像素）或 4;h;w t（窗口像素）时怎么算
app.aspectLocked = false
app.onDeviceReport('6;39;15') // 39/15 = 2.6
console.log(`[preview] CSI 6;39;15 → cellAspect=${app.cellAspect}`)
app.onDeviceReport('4;1040;1600') // 1600×1040 的文本区，76 列 20 行
console.log(`[preview] CSI 4;1040;1600 @76×20 → cellAspect=${app.cellAspect}`)
app.onDeviceReport('6;99;1') // 4.0 之外的离群值应被忽略
console.log(`[preview] 离群值被忽略 → cellAspect=${app.cellAspect}`)
app.aspectLocked = true
app.onDeviceReport('6;20;10') // 锁定后不覆盖
console.log(`[preview] 锁定后 → cellAspect=${app.cellAspect}`)

await app.shutdown()
console.log('\n[preview] 结束：终端已归还，定时器已清理')
