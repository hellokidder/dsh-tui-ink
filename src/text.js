const RESET = '\x1b[0m'
export const useColor = process.env.NO_COLOR === undefined && process.stdout.isTTY !== false

export const paint = (code, text) => (useColor ? `\x1b[${code}m${text}${RESET}` : text)
export const dim = (text) => paint('2', text)
export const bold = (text) => paint('1', text)
export const red = (text) => paint('31', text)
export const green = (text) => paint('32', text)
export const yellow = (text) => paint('33', text)
export const blue = (text) => paint('34', text)
export const magenta = (text) => paint('35', text)
export const cyan = (text) => paint('36', text)

/** 一个码位占几个终端单元格。够用版：东亚宽字符与 emoji 记 2。 */
export function charWidth(cp) {
  if (cp === 0) return 0
  if (cp < 32 || (cp >= 0x7f && cp < 0xa0)) return 0
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0x9fff) ||
    (cp >= 0xa000 && cp <= 0xa4cf) ||
    (cp >= 0xa960 && cp <= 0xa97f) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe19) ||
    (cp >= 0xfe30 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1f64f) ||
    (cp >= 0x1f900 && cp <= 0x1f9ff) ||
    (cp >= 0x20000 && cp <= 0x3fffd)
  ) {
    return 2
  }
  return 1
}

export function textWidth(text) {
  let width = 0
  // 先去掉 ANSI/APC/OSC，避免把转义序列算成可见字符
  for (const ch of String(text).replace(/\x1b\[[0-9;]*m|\x1b_[^\x07]*\x07|\x1b\][^\x07]*\x07/g, '')) {
    width += charWidth(ch.codePointAt(0))
  }
  return width
}

/**
 * 按单元格宽度折行：有空格优先在最后空格处断（保住英文单词），
 * 没有空格（中文、长路径）就硬切。保留空行。
 */
export function wrapText(text, cols) {
  const limit = Math.max(1, cols)
  const out = []
  for (const rawLine of String(text).split('\n')) {
    if (rawLine === '') {
      out.push('')
      continue
    }
    let line = ''
    let width = 0
    for (const ch of rawLine) {
      const w = charWidth(ch.codePointAt(0))
      if (width + w > limit && line !== '') {
        const cut = line.lastIndexOf(' ')
        if (cut > 0) {
          out.push(line.slice(0, cut))
          line = line.slice(cut + 1)
          width = textWidth(line)
        } else {
          out.push(line)
          line = ''
          width = 0
        }
      }
      line += ch
      width += w
    }
    out.push(line)
  }
  return out
}

/** 可见宽度：忽略 ANSI 转义序列。 */
const ANSI_ANY = /\x1b\[[0-9;]*m|\x1b_[^\x07]*\x07|\x1b\][^\x07]*\x07/g

export function visibleWidth(text) {
  return textWidth(String(text).replace(ANSI_ANY, ''))
}

/** 按单元格截取一段（start 是起始单元格，width 是宽度）。 */
export function sliceCells(text, start, width) {
  let cells = 0
  let taken = 0
  let out = ''
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0))
    if (cells + w <= start) {
      cells += w
      continue
    }
    if (taken + w > width) break
    out += ch
    taken += w
    cells += w
  }
  return out
}

/** 按可见宽度裁剪，保留 ANSI 序列且不切断样式（超出部分丢弃）。 */
export function truncateAnsi(text, cols) {
  let visible = 0
  let out = ''
  for (let i = 0; i < text.length; ) {
    if (text[i] === '\x1b') {
      const match = /^(?:\x1b\[[0-9;]*m|\x1b_[^\x07]*\x07|\x1b\][^\x07]*\x07)/.exec(text.slice(i))
      if (match !== null) {
        out += match[0]
        i += match[0].length
        continue
      }
    }
    const cp = text.codePointAt(i)
    const ch = String.fromCodePoint(cp)
    const w = charWidth(cp)
    if (visible + w > cols) break
    out += ch
    visible += w
    i += ch.length
  }
  return out
}

/** 把一行裁到 cols 单元格以内，超出用 … 收尾。 */
export function truncateText(text, cols) {
  if (textWidth(text) <= cols) return text
  let out = ''
  let width = 0
  for (const ch of text) {
    const w = charWidth(ch.codePointAt(0))
    if (width + w > cols - 1) break
    out += ch
    width += w
  }
  return `${out}…`
}

/** 从尾部截取能放进 cols 的一段（输入行滚动时用，保尾部可见）。 */
export function tailText(text, cols) {
  if (textWidth(text) <= cols) return text
  const chars = [...text]
  let out = ''
  let width = 0
  for (let i = chars.length - 1; i >= 0; i--) {
    const w = charWidth(chars[i].codePointAt(0))
    if (width + w > cols - 1) break
    out = chars[i] + out
    width += w
  }
  return `…${out}`
}
