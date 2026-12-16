/**
 * 用户消息组件。
 *
 * 一块带背景色的「气泡」（不带边框），整行铺满终端宽度（左右无外边距），
 * 内部左右各 2 格 padding、上下各 1 行 padding，正文加粗，
 * 按终端宽度自动折行（CJK 双宽正确，原有空行保留）：
 *
 *   （整块背景 = 上下各 1 行空白 padding + 左右 2 格 padding 的内容行）
 *   上下各 1 行非背景空白 margin 由转录层（bodyLayout）负责。
 *
 * 纯函数：text + 可用宽度 → 终端行数组；不依赖 InkApp，preview / 测试可直接调用。
 * 转录层还负责把它「吸顶」（见 InkApp.stickyUserWindow）。
 */
import { textWidth, useColor, wrapText } from './text.js'
import { resetSgr, sgr } from './theme.js'

const MIN_WIDTH = 16
const PAD_X = 2

/** 一条带背景的整行：左右 padding，右侧补齐到 W；颜色来自主题 token（userBg / userFg）。 */
function bgRow(text, W) {
  const left = ' '.repeat(PAD_X)
  const right = ' '.repeat(Math.max(PAD_X, W - PAD_X - textWidth(text)))
  const inner = `${left}${text}${right}`
  if (!useColor) return `${left}${text}${' '.repeat(Math.max(0, W - PAD_X - textWidth(text)))}`
  return `${sgr('userBg')}${sgr('userFg')}\x1b[1m${inner}${resetSgr()}`
}

/**
 * 渲染一条用户消息（背景块，无边框）。
 * @param text - 用户输入（可含换行）。
 * @param width - 可用列数（和转录正文同宽，内部再扣 padding）。
 * @returns 带样式的行数组，每行可见宽度 <= width。
 */
export function renderUserMessage(text, width) {
  const W = Math.max(MIN_WIDTH, Math.floor(width))
  const inner = Math.max(4, W - PAD_X * 2)
  const lines = wrapText(String(text ?? '').replace(/\r\n/g, '\n'), inner)
  const blank = useColor ? `${sgr('userBg')}${' '.repeat(W)}${resetSgr()}` : ' '.repeat(W)
  const out = [blank]
  for (const line of lines) out.push(bgRow(line, W))
  out.push(blank)
  return out
}
