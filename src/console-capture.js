/**
 * TUI 运行期间把 console.* 重定向到日志文件。
 *
 * dsh 的一些插件会直接 console.warn（例如 llm-deepseek-api-key 在模型目录有
 * problem 时），在全屏 alt-screen 下这些字节会落在输入框附近，看起来像界面里
 * 多出一行奇怪文字。既然 TUI 已经接管终端，任何非本插件写出的字节都属于噪声，
 * 统一收进 $DSH_HOME/tui-ink-console.log，用 /logs 查看。
 */
import { appendFileSync, mkdirSync } from 'node:fs'
import { homedir } from 'node:os'
import { dirname, join } from 'node:path'

const LEVELS = ['log', 'info', 'warn', 'error', 'debug', 'trace']

export function captureConsole(home) {
  const file = join(home ?? process.env.DSH_HOME ?? join(homedir(), '.dsh'), 'tui-ink-console.log')
  try {
    mkdirSync(dirname(file), { recursive: true })
  } catch {
    // 目录建不出来就退化为不记录
  }
  const original = {}
  for (const level of LEVELS) {
    original[level] = console[level].bind(console)
    console[level] = (...args) => {
      try {
        const text = args
          .map((arg) => {
            if (typeof arg === 'string') return arg
            try {
              return JSON.stringify(arg)
            } catch {
              return String(arg)
            }
          })
          .join(' ')
        appendFileSync(file, `${new Date().toISOString()} [${level}] ${text}\n`)
      } catch {
        // 日志写不进去不能影响 TUI
      }
    }
  }
  // 宿主/插件也可能绕开 console 直接写 process.stderr（例如 dsh-app-boot 的
  // 「dsh: warning: ... did not activate」只在启动审计时打一次，落在全屏界面上
  // 会把输入框顶花）。TUI 运行期间同样收进日志；退出/热重载时恢复真实 stderr。
  const originalStderr = process.stderr.write
  process.stderr.write = (chunk, encoding, callback) => {
    const cb = typeof encoding === 'function' ? encoding : callback
    try {
      const text = typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8')
      for (const line of text.replace(/\r\n?/g, '\n').split('\n')) {
        if (line !== '') appendFileSync(file, `${new Date().toISOString()} [stderr] ${line}\n`)
      }
    } catch {
      // 日志写不进去不能影响 TUI
    }
    if (typeof cb === 'function') cb()
    return true
  }
  return () => {
    for (const level of LEVELS) console[level] = original[level]
    process.stderr.write = originalStderr
  }
}
