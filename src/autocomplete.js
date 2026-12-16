/**
 * `/` 命令与 `@` 文件的补全：复用 pi-tui 的 CombinedAutocompleteProvider，
 * 但每次调用都用当前的命令表 / cwd / fd 路径新建实例，这样 resume、切目录、
 * 新建 agent 之后补全内容会自动跟上。
 */
import { existsSync } from 'node:fs'
import { CombinedAutocompleteProvider } from '@earendil-works/pi-tui'

const FD_CANDIDATES = [
  '/opt/homebrew/bin/fd',
  '/usr/local/bin/fd',
  `${process.env.HOME ?? ''}/.kimi-code/bin/fd`,
  `${process.env.HOME ?? ''}/.local/bin/fd`,
]

/** 找 fd（优先 PATH，其次常见安装路径），没有就返回 null，让 provider 退回目录扫描。 */
export function resolveFd() {
  const path = process.env.PATH ?? ''
  for (const dir of path.split(':')) {
    if (dir === '') continue
    const candidate = `${dir}/fd`
    if (existsSync(candidate)) return candidate
  }
  for (const candidate of FD_CANDIDATES) {
    if (existsSync(candidate)) return candidate
  }
  return null
}

export class DshAutocompleteProvider {
  constructor(app) {
    this.app = app
    this.triggerCharacters = ['/', '@']
  }

  current() {
    return new CombinedAutocompleteProvider(this.app.autocompleteCommands(), this.app.currentCwd(), this.app.fdPath)
  }

  async getSuggestions(lines, line, col, options) {
    // 每次弹菜单前刷新一次技能目录（内部有 3 秒缓存）
    await this.app.refreshSkills?.()
    const result = await this.current().getSuggestions(lines, line, col, options)
    if (result === null || result === undefined) return result
    try {
      const currentLine = lines?.[line] ?? ''
      const before = currentLine.slice(0, col).trimStart()
      const isCommandContext = before.startsWith('/') && !before.includes(' ')
      if (!isCommandContext || !Array.isArray(result.items)) return result
      const items = result.items.map((item) => ({
        ...item,
        ...(typeof item.value === 'string' && item.label === item.value ? { label: `/${item.value}` } : {}),
      }))
      // 渐进披露：只敲了裸 `/` 时先只列常用命令；输入字母后在全量里过滤
      if (before === '/') {
        const primary = this.app.primaryCommands?.()
        if (primary !== undefined && primary.size > 0) {
          const filtered = items.filter((item) => primary.has(String(item.value ?? '')))
          if (filtered.length > 0) return { ...result, items: filtered }
        }
      }
      return { ...result, items }
    } catch {
      return result
    }
  }

  applyCompletion(lines, line, col, item, prefix) {
    return this.current().applyCompletion(lines, line, col, item, prefix)
  }

  shouldTriggerFileCompletion(lines, line, col) {
    return this.current().shouldTriggerFileCompletion(lines, line, col)
  }
}
