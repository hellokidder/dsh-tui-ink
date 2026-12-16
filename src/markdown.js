/**
 * Markdown → 带样式的终端行。
 *
 * 解析交给 marked（只取 AST，不用它的 HTML 输出），换行和配色走我们自己的
 * 单元格宽度计算，所以中文、代码块、表格都能按终端宽度正确折行。
 */
import { marked } from 'marked'
import { charWidth, dim, paint } from './text.js'
import { border as themeBorder, heading as themeHeading, muted as themeMuted, sgr as themeSgr } from './theme.js'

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
  dim: DIM,
}

/** 行内代码用主题的 code token（没有颜色时退回 dim）。 */
function codePrefix() {
  return themeSgr('code') || DIM
}

/** 一段带样式的文本。 */
const seg = (text, ...styles) => ({ text, styles })

function styled(segment) {
  if (segment.styles.length === 0) return segment.text
  const prefixes = segment.styles.map((name) => (name === 'code' ? codePrefix() : (STYLE_CODES[name] ?? '')))
  return `${prefixes.join('')}${segment.text}${RESET}`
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
        // 只显示链接文字，地址不占版面（需要时用 /link 打开不可见地址的说明再议）
        segments.push(...inlineSegments(token.tokens, [...inherited, 'underline']))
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

/** 去掉 ANSI 后的可见宽度。 */
function visibleWidth(text) {
  let width = 0
  for (const ch of text.replace(/\x1b\[[0-9;]*m/g, '')) width += charWidth(ch.codePointAt(0))
  return width
}

/** 按列宽对齐一个单元格（已含 ANSI 样式）。 */
function padCell(text, target, align) {
  const space = Math.max(0, target - visibleWidth(text))
  if (align === 'center') {
    const left = Math.floor(space / 2)
    return `${' '.repeat(left)}${text}${' '.repeat(space - left)}`
  }
  if (align === 'right') return `${' '.repeat(space)}${text}`
  return `${text}${' '.repeat(space)}`
}

/** 表格：边框 + 对齐；超宽时优先压缩最宽的列。 */
function renderTable(token, width) {
  const align = Array.isArray(token.align) ? token.align : []
  const header = token.header.map((cell) => inlineSegments(cell.tokens))
  const rows = token.rows.map((row) => row.map((cell) => inlineSegments(cell.tokens)))
  const columns = header.length
  const plain = (segments) => segments.map((part) => part.text).join('')
  const cellWidth = (segments) => visibleWidth(plain(segments))

  const widths = new Array(columns).fill(3)
  for (const row of [header, ...rows]) {
    for (let i = 0; i < columns; i++) widths[i] = Math.max(widths[i], cellWidth(row[i] ?? []))
  }

  // 边框占 (columns+1) 个字符 + 每列左右各一个空格
  const overhead = columns + 1 + columns * 2
  let budget = width - overhead
  if (budget >= columns * 3) {
    while (widths.reduce((sum, value) => sum + value, 0) > budget) {
      const widest = Math.max(...widths)
      if (widest <= 3) break
      widths[widths.indexOf(widest)] -= 1
    }
  }

  const border = (left, middle, right) => themeBorder(`${left}${widths.map((w) => '─'.repeat(w + 2)).join(middle)}${right}`)
  const row = (cells, bold) => {
    const parts = cells.map((cell, index) => {
      const text = clipLine(cell.map(styled).join(''), widths[index])
      const padded = padCell(text, widths[index], align[index])
      return bold ? `${BOLD}${padded}${RESET}` : padded
    })
    return `${themeBorder('│')}${parts.map((part) => ` ${part} `).join(themeBorder('│'))}${themeBorder('│')}`
  }

  if (budget < columns * 3) {
    // 太窄放不下边框：退化成“表头: 值”的行
    const lines = []
    for (const cells of rows) {
      const pairs = cells.map((cell, index) => `${plain(header[index] ?? [])}: ${plain(cell)}`)
      lines.push(...wrapSegments([seg(pairs.join('  '))], width))
    }
    return lines
  }

  return [
    border('┌', '┬', '┐'),
    row(header, true),
    border('├', '┼', '┤'),
    ...rows.map((cells) => row(cells, false)),
    border('└', '┴', '┘'),
  ]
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
          lines.push(token.depth <= 2 ? themeHeading(line) : line)
          if (index > 0) break
        }
        break
      }
      case 'paragraph':
        lines.push(...wrapSegments(inlineSegments(token.tokens), width))
        break
      case 'code': {
        for (const line of String(token.text).split('\n')) {
          lines.push(themeMuted(`  ${line}`))
        }
        break
      }
      case 'blockquote':
        for (const inner of renderMarkdown(token.text, Math.max(8, width - 2))) lines.push(`${themeBorder('│ ')}${themeMuted(stripAnsi(inner))}`)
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
