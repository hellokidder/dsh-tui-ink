/**
 * pi-tui 宿主：把终端所有权、alt-screen、差分渲染、resize 交给 pi-tui，
 * 我们只提供一个 Component（render → 整屏行），输入原样喂回 InkApp 的按键解析器。
 *
 * 和原来的手写终端层相比：不再自己写 alt-screen/raw-mode/光标定位，
 * pi-tui 只重写变化的行（CSI 2026 原子刷新），长会话/流式渲染不会整屏闪。
 */
import { CURSOR_MARKER, Editor, ProcessTerminal, TuiAltScreen } from '@earendil-works/pi-tui'
import { DshAutocompleteProvider } from './autocomplete.js'
import { charWidth } from './text.js'
import * as th from './theme.js'

/** 在可见单元格 col 处插入 pi-tui 的光标标记（它负责定位硬件光标）。 */
function insertMarker(line, col) {
  let cells = 0
  let out = ''
  for (let i = 0; i < line.length; ) {
    if (line[i] === '\x1b') {
      const match = /^\x1b\[[0-9;]*m/.exec(line.slice(i))
      if (match !== null) {
        out += match[0]
        i += match[0].length
        continue
      }
    }
    if (cells >= col) return `${out}${CURSOR_MARKER}${line.slice(i)}`
    const cp = line.codePointAt(i)
    const ch = String.fromCodePoint(cp)
    out += ch
    cells += charWidth(cp)
    i += ch.length
  }
  return `${out}${CURSOR_MARKER}`
}

export class PiHost {
  constructor(app) {
    this.kind = 'pi'
    this.app = app
    this.terminal = new ProcessTerminal()
    // TuiAltScreen 的构造器会先注册一个视口监听，把 PgUp/PgDn/滚轮吃掉；
    // 我们在终端层先截获滚动键，自己处理转录滚动。
    const rawStart = this.terminal.start.bind(this.terminal)
    this.terminal.start = (onInput, onResize) => {
      rawStart((data) => {
        if (this.app.handleViewportInput(data)) return
        onInput(data)
      }, onResize)
    }
    this.tui = new TuiAltScreen(this.terminal, true)
  }

  start() {
    const app = this.app
    // 输入框交给 pi-tui 的 Editor（多行、软换行、历史、undo、粘贴都在里面）
    this.editor = new Editor(
      this.tui,
      {
        borderColor: (text) => th.border(text),
        // `/` 命令菜单：选中行整行高亮，描述弱化，滚动提示/无匹配也用主题色
        selectList: {
          selectedText: (text) => th.selected(text),
          description: (text) => th.faint(text),
          scrollInfo: (text) => th.faint(text),
          noMatch: (text) => th.muted(text),
        },
      },
      { paddingX: 0 },
    )
    this.editor.setAutocompleteProvider(new DshAutocompleteProvider(app))
    this.editor.setAutocompleteMaxVisible(5)
    app.attachEditor(this.editor)
    const adapter = {
      focused: true,
      render: (width) => {
        const { lines, cursor } = app.renderFrame(width, this.terminal.rows)
        if (cursor === null) return lines
        return lines.map((line, index) => (index === cursor.row ? insertMarker(line, cursor.col) : line))
      },
      invalidate: () => {},
      // 鼠标事件（点击/滚轮）交给 InkApp：picker 打开时用于点选
      handleMouse: (event) => app.handleMouse(event),
    }
    this.adapter = adapter
    this.tui.setLayoutRoot(adapter)
    // 焦点给 Editor：pi-tui 派发输入时会先过滤键的 release 事件
    this.tui.setFocus(this.editor)
    this.tui.setShowHardwareCursor(true)
    // 只截获全局键；其余交给 pi-tui 派发给 Editor
    this.tui.addInputListener((data) => (app.handleGlobalInput(data) ? { consume: true } : undefined))
    this.tui.start()
  }

  stop() {
    try {
      this.tui.stop()
    } catch {
      // 已经停了
    }
  }

  requestRender() {
    this.tui.requestRender()
  }

  /** 宿主直接写原始字节（例如 OSC 52 剪贴板）。 */
  write(data) {
    this.terminal.write(data)
  }
}
