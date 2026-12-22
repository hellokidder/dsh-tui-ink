import { renderMarkdown } from '../markdown.js'
import { renderUserMessage } from '../user-message.js'
import * as th from '../theme.js'
import { truncateAnsi, truncateText, visibleWidth, wrapText } from '../text.js'

/** Minimum interval between `marked` re-parses while assistant text is still growing. */
export const MARKDOWN_THROTTLE_MS = 100

/**
 * @param {object} entry
 * @param {number} cols
 * @param {number} spinnerFrame
 */
export function layoutKeyForEntry(entry, cols, spinnerFrame) {
  const width = Math.max(4, cols - 3)
  switch (entry.kind) {
    case 'user':
      return `user:${cols}:${entry.text}`
    case 'panel':
      return `panel:${cols}:${entry.text}`
    case 'error':
    case 'info':
      return `${entry.kind}:${width}:${entry.text}`
    case 'assistant':
      return entry.markdown
        ? `asst-md:${width}:${entry.text}`
        : `asst:${width}:${entry.text}`
    case 'tool':
    case 'tool-done': {
      const spin = entry.toolStatus === 'running' ? `:s${spinnerFrame}` : ''
      return `tool:${cols}:${entry.toolStatus}:${entry.toolName}:${entry.toolArgs}:${entry.text}:${entry.duration ?? ''}:${entry.toolError ?? ''}${spin}`
    }
    case 'process-group': {
      const state = entry._state
      const spin = state?.closed ? '' : `:s${spinnerFrame}:o${state?.open ? 1 : 0}`
      let members = ''
      for (const m of entry.members ?? []) {
        if (m.type === 'reasoning') members += `|r${m.text ?? ''}`
        else members += `|t${m.toolStatus}:${m.text}:${m.toolName}:${m.toolArgs}`
      }
      return `pg:${cols}:${state?.closed}:${state?.open}:${state?.turn}${members}${spin}`
    }
    default:
      return `${entry.kind ?? '?'}:${width}:${entry.text ?? ''}`
  }
}

/** Streaming Markdown: reuse last parse for up to MARKDOWN_THROTTLE_MS while text grows. */
export function renderedMarkdownThrottled(entry, width, now = Date.now()) {
  const text = entry.text ?? ''
  const cache = entry.markdownCache
  if (
    cache !== undefined &&
    cache.width === width &&
    cache.parsedText === text &&
    cache.lines !== undefined
  ) {
    return cache.lines
  }
  if (
    cache !== undefined &&
    cache.width === width &&
    cache.text !== text &&
    cache.lines !== undefined &&
    now - (cache.parsedAt ?? 0) < MARKDOWN_THROTTLE_MS
  ) {
    return cache.lines
  }
  const lines = renderMarkdown(text, width)
  entry.markdownCache = { text, width, parsedText: text, lines, parsedAt: now }
  return lines
}

/**
 * @typedef {object} BodyLayoutSlice
 * @property {string} layoutKey
 * @property {string[]} lines
 * @property {{ start: number, end: number } | null} userSpan
 * @property {{ index: number, state: object } | null} turnHit
 */

/**
 * Incremental transcript layout: per-entry slices cached until layoutKey changes.
 *
 * @param {object[]} entries
 * @param {number} cols
 * @param {object} hooks
 * @param {(entry: object, cols: number) => { lines: string[], click: number | null }} hooks.turnProcessLines
 * @param {(entry: object, cols: number) => string} hooks.toolRow
 * @param {number} hooks.spinnerFrame
 * @param {WeakMap<object, BodyLayoutSlice>} [sliceCache]
 */
export function buildBodyLayout(entries, cols, hooks, sliceCache = new WeakMap()) {
  const width = Math.max(4, cols - 3)
  const out = []
  const userSpans = []
  const turnHits = []
  const now = Date.now()

  for (const entry of entries) {
    const layoutKey = layoutKeyForEntry(entry, cols, hooks.spinnerFrame)
    let slice = sliceCache.get(entry)
    if (slice === undefined || slice.layoutKey !== layoutKey) {
      slice = computeEntrySlice(entry, cols, width, layoutKey, hooks, now)
      sliceCache.set(entry, slice)
    }

    const base = out.length
    for (const line of slice.lines) out.push(line)
    if (slice.userSpan !== null) {
      userSpans.push({ start: base + slice.userSpan.start, end: base + slice.userSpan.end })
    }
    if (slice.turnHit !== null) {
      turnHits.push({ index: base + slice.turnHit.index, state: slice.turnHit.state })
    }
  }

  return { lines: out, userSpans, turnHits }
}

/**
 * @param {object} entry
 * @param {number} cols
 * @param {number} width
 * @param {string} layoutKey
 * @param {object} hooks
 * @param {number} now
 * @returns {BodyLayoutSlice}
 */
function computeEntrySlice(entry, cols, width, layoutKey, hooks, now) {
  const lines = []
  let userSpan = null
  let turnHit = null

  if (entry.kind === 'user') {
    const startLine = 0
    lines.push('')
    for (const line of renderUserMessage(entry.text, cols)) lines.push(line)
    lines.push('')
    userSpan = { start: startLine, end: lines.length }
    return { layoutKey, lines, userSpan, turnHit }
  }

  if (entry.kind === 'panel') {
    lines.push(` ${truncateAnsi(entry.text, Math.max(4, cols - 1))}`)
    return { layoutKey, lines, userSpan, turnHit }
  }

  if (entry.kind === 'process-group') {
    const { lines: plines, click } = hooks.turnProcessLines(entry, cols)
    const base = lines.length
    for (const line of plines) lines.push(truncateAnsi(line, cols))
    if (click !== null) turnHit = { index: click, state: entry._state }
    return { layoutKey, lines, userSpan, turnHit }
  }

  if (entry.kind === 'tool' || entry.kind === 'tool-done') {
    lines.push(hooks.toolRow(entry, cols))
    return { layoutKey, lines, userSpan, turnHit }
  }

  if (entry.kind === 'error' || entry.kind === 'info') {
    const prefix = entry.kind === 'error' ? ` ${th.err('✗')} ` : ` ${th.faint('·')} `
    const wrapped = wrapText(entry.text, width)
    for (let i = 0; i < wrapped.length; i++) {
      const line = entry.kind === 'error' ? th.err(wrapped[i]) : th.muted(wrapped[i])
      lines.push(`${i === 0 ? prefix : '   '}${line}`)
    }
    return { layoutKey, lines, userSpan, turnHit }
  }

  if (entry.kind === 'assistant' && entry.markdown) {
    for (const line of renderedMarkdownThrottled(entry, width, now)) lines.push(`   ${line}`)
    return { layoutKey, lines, userSpan, turnHit }
  }

  const wrapped = wrapText(entry.text ?? '', width)
  for (let i = 0; i < wrapped.length; i++) lines.push(`${i === 0 ? '   ' : '   '}${wrapped[i]}`)
  return { layoutKey, lines, userSpan, turnHit }
}

/** One tool call row (exported for layout hooks / tests). */
export function toolRowLine(entry, cols, spinnerChar) {
  const status = entry.toolStatus ?? (entry.kind === 'tool' ? 'running' : 'done')
  const icon =
    status === 'running'
      ? th.warn(spinnerChar)
      : status === 'failed'
        ? th.err('✗')
        : th.ok('✓')
  const name = entry.toolName !== undefined ? th.accentBold(entry.toolName) : ''
  const args = entry.toolArgs !== undefined ? entry.toolArgs : String(entry.text ?? '')
  const duration =
    Number.isFinite(entry.duration) && entry.duration >= 0 ? ` ${th.faint(formatDuration(entry.duration))}` : ''
  const head = name === '' ? ` ${icon} ` : ` ${icon} ${name} `
  const tail =
    entry.toolStatus === 'failed' && typeof entry.toolError === 'string' && entry.toolError !== ''
      ? ` ${th.err(entry.toolError)}`
      : ''
  const room = Math.max(4, cols - visibleWidth(head) - visibleWidth(duration) - visibleWidth(tail) - 1)
  return `${head}${th.muted(truncateText(args, room))}${duration}${tail}`
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms < 0) return ''
  if (ms < 1000) return `${Math.round(ms)}ms`
  return `${(ms / 1000).toFixed(ms < 10000 ? 2 : 1)}s`
}