/**
 * Markdown → 带样式的终端行。
 *
 * 解析交给 marked（只取 AST，不用它的 HTML 输出），换行和配色走我们自己的
 * 单元格宽度计算，所以中文、代码块、表格都能按终端宽度正确折行。
 */
import { marked } from 'marked'
import { charWidth, dim, paint } from './text.js'

const BOLD = '\x1b[1m'
const ITALIC = '\x1b[3m'
const UNDERLINE = '\x1b[4m'
const REVERSE = '\x1b[7m'
const DIM = '\x1b[2m'
const RESET = '\x1b[0m'

const STYLE_CODES = {
  bold: BOLD,
  italic: ITALIC,
  underline: UNDERLINE,
  code: REVERSE,
  dim: DIM,
}

/** 一段带样式的文本。 */
const seg = (text, ...styles) => ({ text, styles })

function styled(segment) {
  if (segment.styles.length === 0) return segment.text
  return `${segment.styles.map((name) => STYLE_CODES[name] ?? '').join('')}${segment.text}${RESET}`
}

/** 把带 ANSI 的行按可见宽度截断（防止超宽把布局撑坏）。 */
function clipLine(line, width) {
  let visible = 0
  let out = ''
  for (let i = 0; i < line.length; ) {
    if (line[i] === '\x1b') {
      const match = /^\x1b\[[0-9;]*m/.exec(line.slice(i))
      if (match !== null) {
        out += match[0]
        i += match[0].length
        continue
      }
      out += line[i]
      i += 1
      continue
    }
    const cp = line.codePointAt(i)
    const ch = String.fromCodePoint(cp)
    const w = charWidth(cp)
    if (visible + w > width) break
    out += ch
    visible += w
    i += ch.length
  }
  return `${out}${RESET}`
}

/**
 * 把样式片段折成行：优先在空格处断，超长单词硬切，显式换行强制断开。
 */
function wrapSegments(segments, width, indent = '', prefixSegments = []) {
  const limit = Math.max(1, width - indent.length)
  const lines = []
  let current = []
  let used = 0

  const flush = () => {
    // 去掉行尾空格，避免右侧出现看不见的填充
    const last = current[current.length - 1]
    if (last !== undefined && last.text.trim() === '') current.pop()
    lines.push(indent + current.map(styled).join(''))
    current = []
    used = 0
  }

  const hardSplit = (piece) => {
    let chunk = ''
    for (const ch of piece.text) {
      const w = charWidth(ch.codePointAt(0))
      if (used + w > limit && (current.length > 0 || chunk !== '')) {
        if (chunk !== '') {
          current.push({ text: chunk, styles: piece.styles })
          chunk = ''
        }
        flush()
      }
      chunk += ch
      used += w
    }
    if (chunk !== '') current.push({ text: chunk, styles: piece.styles })
  }

  for (const segment of segments) {
    for (const piece of segment.text.split(/(\n|\s+)/)) {
      if (piece === '') continue
      if (piece === '\n') {
        flush()
        continue
      }
      const pieceWidth = [...piece].reduce((sum, ch) => sum + charWidth(ch.codePointAt(0)), 0)
      const isSpace = piece.trim() === ''
      if (used + pieceWidth <= limit) {
        current.push({ text: piece, styles: segment.styles })
        used += pieceWidth
        continue
      }
      if (isSpace) {
        if (current.length > 0) flush()
        continue
      }
      if (pieceWidth > limit) {
        hardSplit({ text: piece, styles: segment.styles })
        continue
      }
      if (current.length > 0) flush()
      current.push({ text: piece, styles: segment.styles })
      used = pieceWidth
    }
  }
  if (current.length > 0 || lines.length === 0) flush()
  if (prefixSegments.length > 0 && lines.length > 0) {
    lines[0] = indent + prefixSegments.map(styled).join('') + lines[0].slice(indent.length)
  }
  return lines
}

/** 行内 token → 样式片段。 */
function inlineSegments(tokens, inherited = []) {
  const segments = []
  for (const token of tokens ?? []) {
    switch (token.type) {
      case 'text':
      case 'escape':
        segments.push(...(token.tokens === undefined ? [seg(token.text, ...inherited)] : inlineSegments(token.tokens, inherited)))
        break
      case 'strong':
        segments.push(...inlineSegments(token.tokens, [...inherited, 'bold']))
        break
      case 'em':
        segments.push(...inlineSegments(token.tokens, [...inherited, 'italic']))
        break
      case 'del':
        segments.push(...inlineSegments(token.tokens, [...inherited, 'dim']))
        break
      case 'codespan':
        segments.push(seg(token.text, ...inherited, 'code'))
        break
      case 'link':
        segments.push(...inlineSegments(token.tokens, [...inherited, 'underline']))
        if (token.href !== token.text) segments.push(seg(` (${token.href})`, ...inherited, 'dim'))
        break
      case 'image':
        segments.push(seg(`[图片 ${token.text ?? ''}]`, ...inherited, 'dim'))
        break
      case 'br':
        segments.push(seg('\n'))
        break
      default:
        if (typeof token.text === 'string') segments.push(seg(token.text, ...inherited))
        else if (Array.isArray(token.tokens)) segments.push(...inlineSegments(token.tokens, inherited))
        break
    }
  }
  return segments
}

/** 表格：按可见宽度对齐，超宽时按比例裁剪。 */
function renderTable(token, width) {
  const columns = token.header.length
  const rows = [token.header.map((cell) => inlineSegments(cell.tokens)), ...token.rows.map((row) => row.map((cell) => inlineSegments(cell.tokens)))]
  const plain = (segments) => segments.map((part) => part.text).join('')
  const widths = new Array(columns).fill(3)
  for (const row of rows) {
    for (let i = 0; i < columns; i++) {
      widths[i] = Math.max(widths[i], [...plain(row[i] ?? [])].reduce((sum, ch) => sum + charWidth(ch.codePointAt(0)), 0))
    }
  }
  const separator = 1
  const total = widths.reduce((sum, w) => sum + w, 0) + separator * (columns - 1)
  if (total > width) {
    const scale = (width - separator * (columns - 1)) / widths.reduce((sum, w) => sum + w, 0)
    for (let i = 0; i < columns; i++) widths[i] = Math.max(3, Math.floor(widths[i] * scale))
  }
  const pad = (text, target) => {
    let visible = 0
    for (const ch of text) visible += charWidth(ch.codePointAt(0))
    return `${text}${' '.repeat(Math.max(0, target - visible))}`
  }
  const lines = []
  rows.forEach((row, index) => {
    const cells = row.map((cell, i) => pad(clipLine(cell.map(styled).join(''), widths[i]), widths[i]))
    lines.push(index === 0 ? `${BOLD}${cells.join(' ')}${RESET}` : cells.join(' '))
    if (index === 0) lines.push(dim(widths.map((w) => '─'.repeat(w)).join(' ')))
  })
  return lines
}

/**
 * 渲染一段 Markdown。
 * @param text - 模型输出的原始文本。
 * @param width - 可用列数。
 * @returns 已折行、带 ANSI 样式的行数组。
 */
export function renderMarkdown(text, width) {
  if (text === '') return []
  let tokens
  try {
    tokens = marked.lexer(text)
  } catch {
    return text.split('\n').flatMap((line) => wrapSegments([seg(line)], width))
  }
  const lines = []
  for (const token of tokens) {
    switch (token.type) {
      case 'heading': {
        const styles = token.depth === 1 ? ['bold', 'underline'] : token.depth === 2 ? ['bold'] : ['bold', 'dim']
        for (const [index, line] of wrapSegments(inlineSegments(token.tokens), width).entries()) {
          lines.push(token.depth <= 2 ? paint('36', line) : line)
          if (index > 0) break
        }
        break
      }
      case 'paragraph':
        lines.push(...wrapSegments(inlineSegments(token.tokens), width))
        break
      case 'code': {
        for (const line of String(token.text).split('\n')) {
          lines.push(dim(`  ${line}`))
        }
        break
      }
      case 'blockquote':
        for (const inner of renderMarkdown(token.text, Math.max(8, width - 2))) lines.push(`${dim('│ ')}${dim(stripAnsi(inner))}`)
        break
      case 'list': {
        let index = Number(token.start ?? 1)
        for (const item of token.items) {
          const marker = token.ordered ? `${index++}. ` : '• '
          const content = item.tokens ?? []
          const prefix = `  ${marker}`
          let first = true
          for (const child of content) {
            const childLines =
              child.type === 'list'
                ? renderMarkdown(child.raw ?? '', Math.max(8, width - prefix.length)).map((line) => `  ${line}`)
                : wrapSegments(inlineSegments(child.tokens ?? [{ type: 'text', text: child.text ?? '' }]), Math.max(8, width - prefix.length))
            for (const line of childLines) {
              lines.push(first ? prefix + line : `${' '.repeat(prefix.length)}${line}`)
              first = false
            }
          }
          if (content.length === 0) lines.push(prefix.trimEnd())
        }
        break
      }
      case 'table':
        lines.push(...renderTable(token, width))
        break
      case 'hr':
        lines.push(dim('─'.repeat(Math.max(4, width))))
        break
      case 'space':
        lines.push('')
        break
      case 'html':
        break
      default:
        if (typeof token.raw === 'string' && token.raw.trim() !== '') {
          lines.push(...wrapSegments([seg(token.raw.trim())], width))
        }
        break
    }
  }
  while (lines.length > 0 && lines[lines.length - 1] === '') lines.pop()
  return lines.map((line) => clipLine(line, width))
}

/** 去掉 ANSI，用于嵌套引用等场景。 */
function stripAnsi(text) {
  return text.replace(/\x1b\[[0-9;]*m/g, '')
}
