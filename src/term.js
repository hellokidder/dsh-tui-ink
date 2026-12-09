import { StringDecoder } from 'node:string_decoder'

const ENTER_ALT = '\x1b[?1049h'
const LEAVE_ALT = '\x1b[?1049l'
const HIDE_CURSOR = '\x1b[?25l'
const SHOW_CURSOR = '\x1b[?25h'

/**
 * 终端持有者。三件事：拿/还终端、把字节流切成人能理解按键、把字符串写出去。
 * 全部状态都在真实进程的 stdin/stdout 上，所以 stop() 必须可重入（quit 和
 * effect disposer 都会调它）。
 */
/** 按键解析器：把字节/字符串流切成按键，不负责持有终端。 */
export class KeyParser {
  constructor({ onKey, onDevice }) {
    this.onKey = onKey
    this.onDevice = onDevice
    this.pending = ''
    this.escTimer = null
  }

  feedString(text) {
    this.pending += text
    this.drain()
  }

  reset() {
    clearTimeout(this.escTimer)
    this.pending = ''
  }

  drain() {
    while (this.pending.length > 0) {
      const hit = parseKey(this.pending)
      if (hit === null) {
        // 只收到一个孤立的 ESC：raw 模式下 Esc 键本身就是一个字节，
        // 必须等一小会儿确认后面没有序列跟着，才能当成 Esc 处理。
        if (this.pending === '\x1b') {
          clearTimeout(this.escTimer)
          this.escTimer = setTimeout(() => {
            if (this.pending === '\x1b') {
              this.pending = ''
              this.onKey({ type: 'escape' })
            }
          }, 50)
        }
        return
      }
      this.pending = this.pending.slice(hit.length)
      if (hit.key === undefined) continue
      if (hit.key.type === 'device') this.onDevice?.(hit.key.params)
      else this.onKey(hit.key)
    }
  }
}

export class Terminal {
  constructor({ onKey, onResize, onDevice }) {
    this.out = process.stdout
    this.inp = process.stdin
    this.onKey = onKey
    this.onResize = onResize
    this.onDevice = onDevice
    this.decoder = new StringDecoder('utf8')
    this.parser = new KeyParser({ onKey, onDevice })
    this.started = false
    this._onData = (buf) => this.feed(buf)
    this._onResize = () => this.onResize?.()
  }

  size() {
    return { cols: this.out.columns || 80, rows: this.out.rows || 24 }
  }

  start() {
    if (this.started) return
    if (!this.out.isTTY || typeof this.inp.setRawMode !== 'function') {
      throw new Error('dsh-tui-ink 需要真实的 TTY（stdin/stdout 都是终端）才能接管屏幕')
    }
    this.started = true
    this.wasRaw = this.inp.isRaw ?? false
    this.out.write(`${ENTER_ALT}${HIDE_CURSOR}\x1b[?2004h\x1b[>1u\x1b[2J\x1b[H`)
    this.inp.setRawMode(true)
    this.inp.resume()
    this.inp.on('data', this._onData)
    this.out.on('resize', this._onResize)
  }

  stop() {
    if (!this.started) return
    this.started = false
    this.parser.reset()
    this.inp.off('data', this._onData)
    this.out.off('resize', this._onResize)
    try {
      this.inp.setRawMode(this.wasRaw ?? false)
    } catch {}
    this.inp.pause()
    this.out.write(`\x1b[<u\x1b[?2004l\x1b[0m${SHOW_CURSOR}${LEAVE_ALT}`)
  }

  write(chunk) {
    if (this.started) this.out.write(chunk)
  }

  /**
   * 问终端窗口和字符格的像素尺寸（xterm 的 CSI 16t / 14t），
   * 用来算真实的字符格高宽比。终端不回应也没关系，调用方有兜底值。
   */
  queryMetrics() {
    if (!this.started) return
    this.out.write('\x1b[16t\x1b[14t')
  }

  feed(buf) {
    this.parser.feedString(this.decoder.write(buf))
  }
}

/** 把缓冲区的开头解析成一个按键；不完整时返回 null。 */
export function parseKey(buffer) {
  const ch = buffer[0]
  if (buffer.startsWith('\x1b[200~')) {
    const end = buffer.indexOf('\x1b[201~', 6)
    if (end < 0) return null
    return { length: end + 6, key: { type: 'paste', text: buffer.slice(6, end) } }
  }
  if (ch === '\x1b') {
    if (buffer.length === 1) return null
    const next = buffer[1]
    if (next === '[') {
      // CSI：ESC [ 参数 终止字节
      for (let i = 2; i < buffer.length; i++) {
        const code = buffer.charCodeAt(i)
        if (code >= 0x40 && code <= 0x7e) {
          return { length: i + 1, key: csiKey(buffer.slice(2, i), String.fromCharCode(code)) }
        }
      }
      return null
    }
    if (next === 'O') {
      if (buffer.length < 3) return null
      return { length: 3, key: { type: 'ignore' } }
    }
    return { length: 2, key: { type: 'escape' } }
  }
  switch (ch) {
    case '\r':
      return { length: 1, key: { type: 'enter' } }
    case '\n':
      // Ctrl+J：在输入框里换行（Enter 仍然是发送）
      return { length: 1, key: { type: 'newline' } }
    case '\t':
      return { length: 1, key: { type: 'tab' } }
    case '\x7f':
    case '\b':
      return { length: 1, key: { type: 'backspace' } }
    case '\x03':
      return { length: 1, key: { type: 'ctrl', name: 'c' } }
    case '\x04':
      return { length: 1, key: { type: 'ctrl', name: 'd' } }
    case '\x01':
      return { length: 1, key: { type: 'ctrl', name: 'a' } }
    case '\x05':
      return { length: 1, key: { type: 'ctrl', name: 'e' } }
    case '\x0b':
      return { length: 1, key: { type: 'ctrl', name: 'k' } }
    case '\x15':
      return { length: 1, key: { type: 'ctrl', name: 'u' } }
    case '\x17':
      return { length: 1, key: { type: 'ctrl', name: 'w' } }
    default:
      break
  }
  if (ch.charCodeAt(0) < 0x20) return { length: 1, key: { type: 'ignore' } }
  const cp = buffer.codePointAt(0)
  const text = String.fromCodePoint(cp)
  return { length: text.length, key: { type: 'text', text } }
}

function csiKey(params, final) {
  // 修饰符形如 "1;2"（2 = Shift）、"1;6"（Shift+Ctrl）等
  const modifier = Number.parseInt(String(params).split(';')[1] ?? '', 10)
  const shift = Number.isFinite(modifier) && (modifier === 2 || modifier === 4 || modifier === 6 || modifier === 8)
  if (final === 'A') return { type: 'up', shift }
  if (final === 'B') return { type: 'down', shift }
  if (final === 'C') return { type: 'right', shift }
  if (final === 'D') return { type: 'left', shift }
  if (final === 'H') return { type: 'home' }
  if (final === 'F') return { type: 'end' }
  if (final === '~') {
    if (params === '3') return { type: 'delete' }
    if (params === '5') return { type: 'pageup' }
    if (params === '6') return { type: 'pagedown' }
  }
  // CSI t 是"设备属性报告"（这里的 14t/16t 会回窗口/单元格像素尺寸），不是按键
  if (final === 't') return { type: 'device', params }
  // CSI u：kitty 键盘协议。参数形如 "97;9" 或 "97;9:3"（code;modifiers[:event]）
  if (final === 'u') {
    const [codePart, modPart] = params.split(';')
    const codepoint = Number.parseInt((codePart ?? '').split(':')[0], 10)
    const [modField, eventField] = (modPart ?? '1').split(':')
    const mod = Number.parseInt(modField ?? '1', 10) || 1
    const event = Number.parseInt(eventField ?? '1', 10)
    if (event === 3) return { type: 'ignore' } // 松开：忽略
    const bits = mod - 1
    // Enter / Shift+Enter：Shift 时插入换行，否则发送
    if (codepoint === 13 || codepoint === 10) {
      return (bits & 1) !== 0 ? { type: 'newline' } : { type: 'enter' }
    }
    const ch = Number.isFinite(codepoint) ? String.fromCodePoint(codepoint) : ''
    if ((bits & 8) !== 0) {
      // Super（macOS 的 Cmd）
      if (ch === 'a' || ch === 'A') return { type: 'selectAll' }
      if (ch === 'c' || ch === 'C') return { type: 'copy' }
      return { type: 'ignore' }
    }
    if ((bits & 4) !== 0) {
      return /^[a-z]$/i.test(ch) ? { type: 'ctrl', name: ch.toLowerCase() } : { type: 'ignore' }
    }
    if ((bits & 2) !== 0) return { type: 'ignore' } // Alt：暂不占用
    if (ch !== '') return { type: 'text', text: ch }
    return { type: 'ignore' }
  }
  return { type: 'ignore' }
}
