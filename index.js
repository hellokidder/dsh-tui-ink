import { InkApp } from './src/app.js'
import { captureConsole } from './src/console-capture.js'
import { PiHost } from './src/pi-host.js'
import { applyPeer } from './src/peer.js'

/** @typedef {import('./src/types.js').DshHostContext} DshHostContext */

/**
 * dsh-tui-ink —— 一个长在 dsh 插件树里的终端 UI。
 *
 * 它不 fork dsh、不新增服务：只是最后一个接管终端的插件。
 * 会话、模型调用、工具执行、审批策略全部仍然由宿主拥有，这里只做
 * 「事件 → 字符」和「按键 → 调用」两件事。
 */

export const name = 'dsh-tui-ink'

/** inject 是激活闸门：等 agents 就绪后才 apply，否则拿不到 ctx.agents。 */
export const inject = ['profileContext', 'agents']

/** @param {DshHostContext} ctx */
export function apply(ctx, config) {
  // role: peer —— 跑在桌面 App 的 host 里，只参与交接握手，不接管终端
  if (config?.role === 'peer') {
    applyPeer(ctx, config)
    return
  }
  const restoreConsole = captureConsole(ctx.get('profileContext')?.home)
  ctx.effect(() => {
    const app = new InkApp(ctx, config)
    // 默认用 pi-tui 做渲染宿主（alt-screen + 差分刷新）；
    // DSH_TUI_INK_RENDER=legacy 可以退回原来的手写终端层
    if (process.env.DSH_TUI_INK_RENDER !== 'legacy') app.host = new PiHost(app)
    app.start().catch((error) => {
      process.stderr.write(`[dsh-tui-ink] 启动失败：${error?.stack ?? error}\n`)
      ctx.get('appExit')?.(1)
    })
    // disposer 一定跑在进程退出/热重载之前，终端必须在这里还回去。
    return () => {
      void app.shutdown()
      restoreConsole()
    }
  }, 'dsh-tui-ink.render')
}
