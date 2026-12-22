# dsh-tui-ink

一个长在 DeepSeek Harness 插件树里的终端 UI。不 fork dsh、不新增服务，只是最后一个
接管终端的插件：会话、模型调用、工具执行、审批策略全部仍然由宿主拥有。

> **核心模型：[docs/ownership.md](docs/ownership.md) —— 所有权 · 观测 · 排队。**
> 一个会话同一时刻只有一个写者，但可以有很多观察者；想写的窗口先说一声、排队，等对方
> 跑完当前回合再让出——不抢、不断、不丢消息。整个 TUI 围着这套思路建。

## 跑起来

用你真实的 `tui` profile（关掉 dsh-tui-pi，换成这个 UI；profile 本身不会被改）：

```sh
sh dev/run-tui.sh        # 或 npm start
```

脚本会从自身位置解析仓库根目录，补丁里的插件路径写的是相对 `dev/` 的 `../index.js`
（dsh 按补丁文件所在目录解析），HMR 根目录由 `DSH_TUI_INK_ROOT` 传给配置——仓库挪到哪台
机器、哪个目录都不需要改文件。等价于在仓库根目录执行：

```sh
DSH_TUI_INK_ROOT="$PWD" dsh --profile tui \
  --patch "$PWD/dev/overlay-tui.yml" \
  --patch "$PWD/dev/hmr.yml"
```

如果当前环境不能写 `$DSH_HOME`（例如沙箱里跑，或不想动真实的 `~/.dsh`），用隔离实验场：

```sh
npm run start:lab        # 等价于 sh dev/run-lab.sh
```

它把 `DSH_HOME` 指到 `.lab/home`，首次运行自动初始化只挂 `@deepseek-ai/dsh-base` 的
`ink` profile，再接上 `dev/patch.yml` + `dev/hmr.yml`；凭据从环境变量（如
`DEEPSEEK_API_KEY`）提供，不读取 `~/.dsh`。想换实验场 home 可设 `DSH_INK_LAB_HOME`。

想无 TTY、不花 token 地看界面长什么样：

```sh
npm run preview      # 打印「输入 → 流式 → 工具卡 → 审批 → 提问 → 结束」每一帧
```

## 界面风格与主题

配色统一走语义 token（[src/theme.js](src/theme.js)）：`title / accent / ok / warn / err / muted /
faint / border / model / userBg / userFg / selectedBg / code / heading / link`，组件不再直接写 ANSI 颜色码。
内置三套主题：`dark`（默认）、`light`、`high-contrast`。

```
/theme             查看当前主题与可选值
/theme light       切换并写入 ~/.dsh/tui-ink-theme.json（启动时读取）
```

`DSH_TUI_INK_THEME=light` 可临时覆盖；`NO_COLOR=1` 时所有样式退化为纯文本。

## 顶栏 / 状态栏 / 页脚

- **顶栏**：` 标题 · [对话模式] [权限模式]`，模式和权限是彩色 chip（完全权限用黄色，计划模式再追加
  `[计划模式]`）；运行中在末尾显示 spinner（默认圆点 `⣾⣽⣻⢿⡿⣟⣯⣷`），空闲不显示文字。样式可用 `/spinner` 切换（`braille` 圆点 / `pie` 扇形 ◴◷◶◵ / `square` 方块 ◰◳◲◱ / `sparkle` 闪星 ·✢✳✶✻✽ / `line` 斜线 |/-\ / `dots` braille 小点 / `half` 半圆 ◐◓◑◒），偏好存 `~/.dsh/tui-ink-spinner.json`，`DSH_TUI_INK_SPINNER` 环境变量优先；`DSH_TUI_INK_REDUCE_MOTION=1` 时用静态 `…` 代替动画。
- **状态栏**（输入框上方，与正文区之间空一行留出呼吸空间）：`git 分支 · 模型 · 工作目录`，各段用语义色；
  窄屏按优先级省略低优先级项（目录 → 模型 → 分支 …），不会直接截断。
- **底栏**（输入框下方）：不再放通用按键提示，只显示状态和统计——
  `◉ 观测中` / `◷ 排队 N`（在 watch 或排队时）、`已上翻 N 行`（滚动时）、
  `ctx 634.8k/1.0M 61%`（上下文占用，按占用率变绿/黄/红）、`缓存命中 99%`、`输入 2.8M · 输出 675.0k`。
  - `输入` = 累计未缓存输入 tokens（每轮 `usage.inputTokens`）；`输出` = 累计输出 tokens（`usage.outputTokens`）
  - `缓存命中` = 缓存读 ÷（输入 + 缓存读 + 缓存写），与 App 的会话统计口径一致
  - 弹窗打开或正在选区时，底栏临时切换为对应的按键提示（此时按键提示仍然必要）
  - 状态型提示（`只读观察 <id> · … · 历史 N 条`、`已获取会话所有权…`、`占用者正在收尾…`）也显示这里，
    8 秒后自动回到统计行；**不写进转录正文**
- **空会话首页**：鲸鱼动画播完后显示一张欢迎卡片（目录/模型/分支/build + 常用入口）；
  鲸鱼仅在启动动画与 `/orca` 时出现，不再长期盖在正文上。
- **思考过程（turn process，对齐 DSH App 的 TurnProcessNodeView / ChatGroupSeat）**：每个 turn
  一个过程块。运行中：spinner + 实时活动标题（`正在分析请求` / `正在运行命令 · <参数>`）+
  过程区只显示**最近 5 行**（封顶、跟底，上面有 `…` 省略）；结束后折叠成一行
  `▸ 已完成，用时 2分49秒`（中断/取消 → `已停止`，出错 → `处理失败`）。
  `Ctrl+O` 或**点击这行**展开/收起最近 turn 的过程：按 App 口径每个「reply / 用户输入之间」的
  过程组一段（通常一个 turn 一组），组标题如 `已读取文件，执行了命令`（按调用次数降序、前 3 类，
  2 类用「并」），下面是 reasoning 全文 + 逐条工具行；不再做二级折叠。运行中展开可看全过程。
- **工具调用行**：统一组件渲染——运行中黄色 spinner、完成绿色 ✓ + 耗时、失败红色 ✗ + 错误摘要：
  ` ⠋ bash ls -la` / ` ✓ bash ls -la 420ms` / ` ✗ read_file src/app.js 38ms ENOENT: …`
- **弹窗 / 选择器**：审批、提问、`/resume` 选择器共用同一套主题卡片：彩色标题、整行高亮选中项、
  底部 keycap 化的提示行。

## 按键

| 键 | 作用 |
| --- | --- |
| `Enter` | 发送 |
| `Ctrl+O` | 展开 / 收起最近一个 turn 的「思考过程」（也可点击标题行） |
| `Ctrl+C` | 正在跑 → 取消本轮；输入框有字 → 清空；都空 → 退出 |
| `Ctrl+D` | 退出 |
| `↑` `↓` / `PgUp` `PgDn` | 翻历史 |
| `←` `→` `Ctrl+A` `Ctrl+E` | 移动光标 |
| `Ctrl+U` `Ctrl+K` `Ctrl+W` | 删到行首 / 行尾 / 删一个词 |
| `Esc` | 正在播虎鲸 → 停播；否则清空输入（弹窗里 = 取消） |
| 审批弹窗 `y` / `n` | 允许一次 / 拒绝 |
| 提问弹窗 `2` 或 `1,3` + `Enter` | 选序号；输入其它文字 = 自定义回答；空回车 = 跳过 |

## 填充方式

鲸鱼可以换四种字符集，`/fill` 切换（`DSH_TUI_INK_WHALE_FILL` 设默认）：

| 方式 | 字符 | 每格分辨率 | 观感 |
|---|---|---|---|
| `braille`（默认） | U+2800 盲文块 | 2×4 点 | 细节最多，笔画最细 |
| `quad` | U+2596 象限块 `▘▝▖▗▙▛▜▟█` | 2×2 格 | 实心、块面感强，像像素画 |
| `half` | `▀▄█` | 1×2 格 | 复古 1-bit 像素 |
| `ascii` | ` ·:-=+*#%@` | 1×1 格 | 最通用，密度渐变 |

同一帧四种画法的对照：

```sh
node dev/fills.mjs 48 72 20     # 帧号 列数 行数
```

真要还原 App 那种抗锯齿圆点，靠字符做不到——需要 Sixel / Kitty 图形协议直接贴像素，
那是另一条实现路线（目前没做）。

## 会话选择器（/resume）

全屏 modal，按手机终端也友好的方式设计：

```
 选择会话  12 个 · 第 1/2 页
 本工作区 全部对话
 过滤：▌
❯ 01) 修复会话恢复失败的 bug    dsh-tui-ink  运行中
  02) 研判 agent 审核结果修改建议  Hungry      空闲
...
 数字直选 · ↑↓ 移动 · ⇥/←→ 切换 · Enter 打开（只读观察；输入时获取所有权） · Esc 取消
```

- **Enter 打开 = 只读观察（watch）**：不抢写锁，立刻重放历史并跟随日志增量；
  你输入消息时会自动获取会话所有权（不会打断占用者正在跑的一轮，等它结束再让出）；
- **鼠标/触摸**：点某一行直接打开，点 Tab 切换，滚轮移动高亮（手机终端开着鼠标模式时可直接点）；
- 数字 `1`–`9`：搜索框为空时**直接打开**对应行（不依赖鼠标时两个按键完成切换）；
- `↑`/`↓` 移动，`PgUp`/`PgDn` 翻页，`Enter` 打开高亮行；
- `Tab` 或搜索框为空时的 `←`/`→` 切换两个 Tab；
- 字母进搜索框（标题/目录/id 模糊匹配），`Backspace` 删除，`Esc` 关闭；
- 状态列显示**写锁占用者**：`本机`（这个 TUI）/ `App`（桌面端）/ `TUI`（另一个终端）/
  `空闲`（没人持有），被占用且正在跑回合时显示 `▶` 前缀；在装了 `lsof` 的 Linux/macOS 上
  用 `lsof` 查 `<会话>/session.lock` 的持有进程，再按 tty 区分 App 与 TUI（**软依赖**：
  没有 `lsof` 时仍可列出会话，只是占用者列显示为空闲）；可见页结果带 TTL 缓存，2.5 秒轮询一次；
- 每行时间列是**上次更新时间**（会话日志的 mtime）：`刚刚` / `12m` / `3h` / `2d`，
  超过一周显示 `MM-DD HH:mm`，列表按更新时间倒序排列；
- 列表加载是异步的（先显示"加载中…"），标题优先读 `session_projcache`，
  不再为了列表去折每条会话的日志；
- 宽屏一行一条（80 列左右），窄屏自动变成两行一条（标题一行、目录·状态·时间一行），
  手机终端也读得清。

## console 输出不会弄花界面

TUI 运行期间 `console.*` 会被重定向到 `$DSH_HOME/tui-ink-console.log`，用 `/logs` 查看最近 10 条。
dsh 有些插件会直接 `console.warn`（例如 `llm-deepseek-api-key` 在模型目录有问题时），
在 alt-screen 下这些字节会落在输入框附近，看起来像多出一行乱码 —— 现在统一收进日志文件。
退出 TUI 时会恢复 console。

## 会话交接（TUI ↔ App）：默认 watch，输入即取所有权

> 完整的设计方案（状态机 / 时序 / 文件协议 / 不变量 / 代码地图）见 [docs/ownership.md](docs/ownership.md)。本节是浓缩版。

DSH 的会话是单写者：`<会话目录>/session.lock` 的内核 flock 由持有进程维持，没有过期。
本插件把「切换窗口」做成**无感的 watch + 按需获取所有权**，没有独立的 takeover 模式：

- **打开 / 切换会话（`/resume`、选择器）= 只读观察（watch）**：
  重放全量历史（`sessionQuery.readSession`），之后每 250ms 跟读日志增量
  （`sessionPersistence.open(id, 'read')`，读句柄不占锁），状态行显示 `◉ 观测中`；
- **TUI 端输入消息 = 自动获取所有权**：
  消息立刻画进转录并排队，同时写 `handoff.request.json`；每 150ms 重试 `agents.resume`，
  占用者让出写锁的那一刻拿到所有权，然后把排队消息按顺序发出去；
- **占用者一侧（App 的 `role: peer`，或另一个 TUI 里的 peer 行）收到请求后**：
  - 正在跑回合（`agent.status === 'running'`）就先 `agent.whenIdle()` 等这一轮自然结束，
    绝不中途打断（ack 写 `waiting`，TUI 提示「正在收尾当前回合」）；
  - 回合结束（或空闲）后只释放这一个会话的写句柄（dispose 该 agent 的 Cordis 生命周期
    effect），App Host 不退出、其他会话不受影响；写 ack `released`；
  - 被释放的一方收到 `agent/disposed` 后自动退回只读观察（不会重复重放历史）；
- **App 端输入 = 同样的逻辑从 App 侧触发**：
  App 的 `session.prompt` / resume 走 `sessionController.resolveAgent`，被 TUI 持有时内核
  返回 `session/writer-held`；App host 的 peer 拦截这个结果，写 `handoff.app-request.json`
  请 TUI 让出——TUI 空闲就让、跑回合就等回合结束（ack 写 `waiting` → `released`），
  peer 轮询重试 `resolveAgent` 拿到写锁后把结果照常返回，App 的发送/切换自然成功；
- `/yield`：手动释放写句柄，TUI 留在会话里当只读观察者；`DSH_TUI_INK_IDLE_YIELD=60`
  可让空闲 N 秒自动让出（默认关闭）；
- 退出 TUI 时自动释放（dispose）并清掉交接痕迹。

文件协议（都在会话目录里，`src/handoff.js`）：

```
handoff.request.json      TUI → App peer：{ from: 'ui', pid, at }
handoff.ack.json          App peer → TUI：{ by: 'peer', status: 'waiting'|'released'|'needs-ui' }
handoff.app-request.json  App peer → TUI：{ from: 'app', pid, at }
handoff.app-ack.json      TUI → App peer：{ by: 'tui', status: 'waiting'|'released' }
```

### App 端 watch 桥（host peer 里）

TUI 拿着写锁时，App 的客户端没法从 host 拿到 live session 事件，原本会退化成「冷读」：

- 冷读遇到未闭合的回合会在内存里补一条 `turn/end interrupted` → App 渲染成红色「任务已停止」；
- host 发 `api-session/removed` 后 App 把会话从列表里移除、输入框禁用（`removed=true`）。

App host 的 peer 在把会话让给 TUI 之后继续替客户端「跟读」并桥接：

- **事件桥**：用只读句柄（`sessionPersistence.open(id, 'read')`，每 200ms）跟读 TUI 写入的
  日志增量，按 seq 顺序 `ctx.emit('session/event', { id }, event)` 到 host 总线——
  App 客户端那些 follow 流（监听 `session/event`）就能收到实时事件；`turn/start` /
  `turn/end` 同步 `api-session/status`，`session/title` / `turn/end` 后重发 summary；
  桥接起点严格对齐客户端 journal 游标（follow 快照的 `cursor + 1`，或释放前
  `agent.session.seq`），避免漏 seq 触发客户端「session event stream skipped seq」而把会话打成加载失败；
- **去掉假 interrupted**：给 `sessionQuery` 的 observation reader 打补丁——被 watch 的会话
  返回观测时截掉 `persistedEventCount` 之后的合成 closers，并把 `cursor` / `projections.asOfSeq`
  对齐到最后一条已落盘事件（follow 快照的游标正好接上桥接事件的 seq）；
- **重新挂回列表**：释放后立刻用 host 的冷会话列表重建 summary 发 `api-session/added`
  （`agentAvailable:false`），客户端 `handleRemoved(false)`，输入框重新可用；
  `sessionController.list(signal)` 运行时只收 signal、直接返回数组（兼容 `{items}` 形态）；
  释放后 App 的 watch 态仍可正常输入发送——prompt 撞 `writer-held` 后由 peer 写
  `handoff.app-request.json` 排队，等 TUI 空闲让出写锁后自动拿到所有权并发送；
- **App 打开别的 TUI 持有的会话**：patch `webController.follow`，发现该会话写锁被其他进程
  持有（`lsof session.lock`）也进入 watch；
- App 端一输入 → `resolveAgent` 拿回写锁 → host 里重新出现 live agent → watch 自动停止，
  恢复原生 live 路径。

限制：只桥接落盘事件，没有 `assistant-stream` 的逐 token 流式帧（一条 assistant 消息在
`assistant/message` 落盘时出现）；projections（标题/用量）只在 `turn/end`、`session/title`
后靠重发 summary 刷新；全是 DSH 内部钩子（`sessionQuery._observations`、`sessionController.agents`、
`webController.follow`、Cordis 生命周期 effect），DSH 升级可能失效（失效时退回冷读）。

`role: peer` 是同一插件包在 App / 别的 TUI 进程里的另一种模式，它不碰终端：

```
# profile 的 cordis.patch.yml（ink profile 已加；desktop profile 也加了同一行）
- insert:
    - id: dsh-tui-ink-peer
      name: dsh-tui-ink
      config:
        role: peer
```

当前 DSH 0.3.x 还没有公开的「按会话释放」API，peer 用 Cordis 生命周期 effect
（`agentLoop.lifecycle(<id>)` / `agentLoop.scope(<id>)`）只 dispose 这一个 agent；
等公开接口出现后会先走公开接口。

## 渲染宿主（pi-tui）

默认由 `@earendil-works/pi-tui` 接管终端：alt-screen、raw mode、resize、**差分渲染**
（只重写变化的行，用 CSI 2026 原子刷新）都交给它；我们只提供一个 `Component`，
把 `renderFrame()` 的结果按行返回。同样的操作在 pty 里对比，输出字节从 366KB 降到 141KB。

```
DSH_TUI_INK_RENDER=legacy sh dev/run-tui.sh   # 退回手写终端层（对照/排障用）
```

下一步迁移（未做）：用 pi-tui 的 `Editor` 替换自写输入框与选区，用 `Image` 组件显示位图鲸鱼/工具结果图片。

## `/` 命令与 `@` 文件补全

输入框里键入 `/` 或 `@` 会在**输入框上方弹出浮层菜单**（类似 modal，带边框，覆盖正文区底部若干行，
**不改变正文区布局**，不会因为菜单开关而重新排布/晃动对话内容；最多 5 行，选中项整行高亮，描述弱化显示）：

- **渐进披露**：只敲裸 `/` 时先列常用命令（`/help` `/new` `/resume` `/clear` `/model`，
  有 preset 时加 `/mode`）；继续输入字母就在**全量命令**（含宿主命令与技能）里过滤。
- 不可用的命令不出现（例如没启用 agent preset 的 profile 不显示 `/mode`）；`/help` 才是全量分组面板。

```
 ╭─ 命令 ────────────────────────────────────────╮
 │ → /help       查看命令与快捷键                 │
 │   /new        新建会话                        │
 │   /resume     打开/切换会话（只读观察）        │
 │   /clear      清空转录                        │
 │   /model      查看当前模型                    │
 ╰──────────────────────────────────────────────╯
 master*  ·  deepseek-official/deepseek-flash  ·  dsh-tui-ink
 ╭───────────────────────────────────────────────────────────────────╮
 │ ❯ /                                                               │
 ╰───────────────────────────────────────────────────────────────────╯
```

- `/`：补全三来源 —— 本地命令、宿主 `ctx.commands` 注册的命令（需要 live agent）、
  以及**用户可调用的技能**（`ctx.skills.list()` 里 `userInvocable` 的条目，3 秒缓存）；
  `Enter` **选中并立即执行**，`Tab` 只插入（给需要参数的 skill 留出继续输入的空间）。
- 提交时的分流：本地命令→本地执行；宿主命令→`ctx.commands.execute()`；其余 `/name`
  （例如技能）→ 作为普通用户消息发给模型，不再报"未知命令"。
- `@`：文件补全，用 `fd`（PATH 或 `~/.kimi-code/bin/fd` 等常见位置）做整树模糊搜索并尊重
  `.gitignore`；没有 `fd` 时退回目录扫描。`Tab`/`Enter` 都只插入，不发送。
- `↑`/`↓`/`PgUp`/`PgDn` 移动，`Esc` 只关列表（不清空输入），继续输入即过滤，无匹配时列表消失。
- 触发字符是 `['/', '@']`；`/` 只在行首/空白后触发，`@` 支持 `@"带 空格的 路径"`。

## 输入框样式

默认是圆角卡片（`card`），`/style plain` 可以切回单行：

```
 ≫ dsh-tui-ink · master* · ctx 12.3k/1.0M 1%
 ╭─────────────────────────────────────────────────────────────╮
 │ ❯ 输入内容                                                   │
 ╰─────────────────────────────────────────────────────────────╯
 Enter 发送 · Ctrl+C 取消/退出 · ↑↓ 翻历史
```

- 卡片占 3 行（上下边框 + 输入行），正文相应少 2 行；
- 审批/提问弹窗会**显示在卡片里**（多行时卡片自动变高）；
- 光标按 `│ ❯ ` 四格偏移定位，输入超宽时左侧滚出、右侧边框不破；
- `/style card` / `/style plain` 实时切换，`DSH_TUI_INK_COMPOSER=plain` 设默认。

输入框在 pi-tui 模式下由 `Editor` 驱动（多行、软换行、历史、undo、kill-ring、粘贴标记），
卡片外框和状态行仍是我们的；`DSH_TUI_INK_RENDER=legacy` 时退回自写输入框（保留选区）。

键位差异（Editor 没有选区 API）：

| 键 | pi 模式 | legacy 模式 |
|---|---|---|
| `Enter` | 发送 | 发送 |
| `Shift+Enter` / `Ctrl+J` | 换行 | 换行 |
| `Ctrl+A` / `Cmd+A` | **复制整个输入框内容**（无高亮） | 全选（反显） |
| `Ctrl+C` / `Cmd+C` | 有内容→清空；在跑→取消；否则退出 | 有选区→复制，否则同上 |
| `Shift+←/→` | 编辑器内移动/扩选（编辑器语义） | 扩选并复制 |

输入框支持多行：

- **粘贴**走 bracketed paste（`CSI 200~`），换行原样进输入框，不会被当成"发送"；
- `Shift+Enter` 换行（需要终端支持 kitty 键盘协议：Ghostty / Kitty / WezTerm），`Ctrl+J` 是通用兜底；`Enter` 仍然是发送；
- 输入框最多显示 8 行，跟随光标滚动，卡片自动变高；多行时 `↑`/`↓` 移动光标而不是翻历史；
- `Home`/`End` 作用于当前行。

输入框内的选区（像编辑器一样）：

| 键 | 行为 |
|---|---|
| `Ctrl+A` | 全选输入框内容（行首交给 `Home`） |
| `Shift+←/→` | 从光标处扩选/缩选 |
| `Ctrl+C` | 有选区时复制（OSC 52 + macOS `pbcopy` 兜底），无选区时才是"取消回合/退出" |
| 直接打字 / `Backspace` | 替换或删除选区 |
| `Esc` | 先取消选区；没有选区时才清空输入 |

`Ctrl+A` / `Ctrl+C` 在所有终端都可用。启动时还会开启 kitty 键盘协议（`CSI > 1 u`），
所以支持超键的终端（Kitty / Ghostty / WezTerm 等）里 **`Cmd+A` 全选、`Cmd+C` 复制** 也能用；
不支持的终端（Terminal.app、默认 iTerm2）照旧由终端自己处理 `Cmd`，应用内键位不受影响。
退出时会 `CSI < u` 弹回协议状态。

但**终端自己的快捷键优先于协议**。例如 Ghostty 默认 `super+a=select_all`，`Cmd+A` 在终端层就被吃掉，
应用永远收不到。要让它进到输入框，需要在 `~/.config/ghostty/config` 里改绑：

```ini
keybind = cmd+a=text:\x01     # 直接发 Ctrl+A，确定性最高
# 或者：keybind = cmd+a=unbind # 交给应用转发（需要应用开了 kitty 协议）
```

## 命令

`/help` `/model` `/mode` `/clear` `/new` `/resume` `/yield` `/theme` `/reload` `/orca` `/style` `/aspect` `/fill` `/logs` `/quit`

`/help` 按分组（通用/会话/模式/视图/其它）排成对齐的两列命令面板，按当前宽度自动折行，
只列出当前 profile 可用的命令。

`/resume` 打开会话选择器（全屏 modal，两个 Tab + 模糊搜索 + 更新时间排序）：
选中后进入**只读观察**（重放历史 + 跟随增量）；接着输入消息会**自动获取会话所有权**
（占用者正在跑回合时等它跑完再让出），然后发送。没有 `/takeover` / `!` 强占命令。

`/reload` 通过宿主的 `hmr.reconcileProfile()` 原地重载插件；重载前会把当前会话写进
`$DSH_HOME/tui-ink-reload.json`，新实例启动时读到就自动 `/resume`，所以热重载**不丢对话**。
恢复期间不显示欢迎卡片、不重播鲸鱼动画、不做历史消息吸顶级联，整个过程基本无缝；
重载前是写锁持有者的话，新实例恢复会话后会自动重新取回所有权（不再停在「◉ 观测中」）。

`/orca`（别名 `/whale`）随时把虎鲸动画放一遍：5.7 秒、盖住正文，播完自动回到会话；`Esc` 可以打断。

`/aspect` 校准字符格子的高宽比：不带参数会画一个 20 列的「方块」并注明来源，看起来不是正方形就 `/aspect 2.4` 这样调。

启动时会自动测量：向终端发 CSI `16t`（字符格像素尺寸）和 `14t`（窗口像素尺寸），
收到回报就按 `行高/字宽` 算出真实比例；终端不应答就退回默认 2.6。`/aspect` 手调或
`DSH_TUI_INK_CELL_ASPECT=2.4` 会锁定，不再被自动测量覆盖。

## 首页鲸鱼

启动时自动播一次欢迎动画；播完后空会话显示欢迎卡片（有内容后不再显示）。`/orca` 是手动全屏播放（splash 模式，盖住正文，结束自动恢复）。素材是 dsh 网页版首页那只虎鲸，5.71 秒，137 帧。

素材是 dsh 自带的 `@deepseek-ai/dsh-client-ui-brand-official/assets/breach-atlas.webp`：
2304×1296 的图集，12 列 × 12 行排 137 帧，每帧 192×108 格；**R 通道存圆点半径、G 通道存不透明度**，
所以它本来就是点阵而不是照片。终端这边一个 Braille 字符是 2×4 个点，192×108 正好落成
96 列 × 27 行，宽高比 96:54 = 192:108，不用拉伸。

尺寸是自适应的（并按字符格高宽比校正，见 `/aspect`）：解码产物是**源分辨率的 1bit 位图**，
运行时按终端可用区铺满 95% 宽度再定行数，最多到 160 列；比源分辨率小时走盒式平均（保住细点和浪花），
放大时走双线性插值（不会一格一块）。

| 终端可用区 | 鲸鱼尺寸（aspect 2.6） |
|---|---|
| 44×11 | 41×9 |
| 76×17 | 72×16 |
| 96×27 | 91×20 |
| 120×25 | 114×25 |
| 200×50 | 160×35（上限） |

低于 16 列或 6 行直接不画 —— 全程不裁切。

```
assets/breach-atlas.webp   原始图集（189KB，留着以便重新生成）
assets/whale.bits.gz       137 帧 × 192×108 的 1bit 位图（30KB，运行时采样）
dev/extract-whale.mjs      webp → PNG（sips）→ 像素解码 → 打包位图 → gz
```

重新生成（只在改阈值/网格时才需要，`sips` 是 macOS 自带）：

```sh
npm run whale         # 重新生成并打印几帧预览
```

运行时零依赖：`node:zlib` 解压 + `node:fs` 读文件，没有 native 模块、不联网。
每帧的采样结果按 (帧号, 列, 行) 缓存，24fps 播放时不会重复计算。

## 现在的边界

- **思考过程 / reasoning**：以可折叠「过程块」展示活动标题与工具步骤，不单独渲染模型原始 reasoning 通道；**无语法高亮**。
- **Markdown**：助手正文走 `marked` 渲染（表格、列表等）；用户气泡仍按纯文本折行；无代码块语法着色。
- **会话**：`/resume` 可列出并只读观察本机 `DSH_HOME` 下的历史会话；写操作需先接管所有权。`/reload` 热重载后会自动 resume 标记里的会话。
- **子代理审批**：只读观察时对非当前 session id 仍 `next()` 透传；**已接管所有权且 agent 存活**时，子代理 session 上的审批/提问也会在父会话 TUI 弹窗（无单独子会话 UI）。
- **性能**：转录走增量 `bodyLayout`（按条目缓存 layout slice，Markdown 流式节流到 ~100ms）；超长会话在内存中按 `MAX_ENTRIES`（3000）裁掉最旧条目，底栏会短暂提示省略数量。
- **环境**：会话列表可选依赖 `lsof` 读锁（缺失时占用者列显示为空闲；`DSH_TUI_INK_LOCK_PROBE_TTL_MS` 可调缓存）；App **peer** 模式与 DSH 0.3.x 内部 API 耦合，升级宿主需回归。
- 只有 `dsh-base` 的 profile 里没有 `ask_user_question` 工具；要让它出现得挂
  `@deepseek-ai/dsh-tool-ask-user`（真实 tui profile 里已有）。

## 热重载

`/reload` 走宿主的 `hmr` 服务：

1. 把当前会话 id 写进 `$DSH_HOME/tui-ink-reload.json`（新实例起来会 `/resume` 回来）
2. 碰一下入口文件 mtime（带 `hmr.root` 监听的启动方式也能感知到）
3. 直接 `hmr.runExclusive(() => hmr.reconcileProfile())` 让宿主重新组合 profile：
   它会逐出被改过的模块并重启受影响的插件（包括本插件），**不依赖 dev/hmr.yml 的 root 配置**

实测（真 pty）：`/reload` → `alt-screen` 退出 → 重新进入 → 新实例自动 `/resume` 回原会话。
旧实例的写句柄在卸载时 dispose；新实例会等 agent 工厂注册好（最多 15 秒）再 resume。

限制：

- 重载 = 插件重建，正在跑的回合会被取消（agent handle 被 dispose）；
- 屏幕会闪一下（还终端 → 重新进 alt screen）；
- 依赖宿主 0.3 的 `hmr.reconcileProfile()`；没有 hmr 服务时只提示、不重载。

## 结构

```
index.js          插件契约：name / inject / apply + effect disposer
src/term.js       终端持有：alt screen、raw mode、按键解析、还原
src/text.js       宽度/折行/配色（CJK 双宽）
src/theme.js      语义色 token 与三套主题（dark / light / high-contrast）
src/user-message.js  用户消息组件（背景块 + padding + 加粗正文）
src/affix-prompt.js   affix-prompt 剥落式吸顶状态机（纯函数）
src/markdown.js   模型回复的 Markdown 渲染
src/app.js        状态机：事件 → 条目、按键 → 调用、渲染、弹窗；所有权/观测/排队
src/handoff.js    会话交接的文件协议（request / ack JSON）
src/peer.js       peer 角色：响应让出请求 + 代 App 跟读会话日志（watch 桥）
src/whale.js      鲸鱼播放器：按时间轴取帧（137 帧 / 24fps）
src/whale-bitmap.js  位图鲸鱼：whale.frames.png.gz + pi-tui renderImage
src/types.js      JSDoc：宿主 ctx / 会话事件 / 渲染帧
docs/ownership.md 核心模型：所有权 · 观测 · 排队（设计方案）
cordis.patch.yml  作为 bundle 安装时用的补丁（name 写包名）
dev/patch.yml     实验场 profile 的覆盖层（相对路径，不改 profile）
dev/overlay-tui.yml  真实 tui profile 的覆盖层（顺便关掉 dsh-tui 行）
dev/hmr.yml       开发用 HMR 覆盖层（监听 DSH_TUI_INK_ROOT）
dev/preview.mjs   无 TTY 预览 / 渲染回归
dev/run-tui.sh    一键启动（真实 tui profile）
dev/run-lab.sh    隔离实验场启动（.lab/home 下的 ink profile）
```

## 用户消息卡片 + affix 吸顶

转录里的用户输入走独立组件 `src/user-message.js` 的 `renderUserMessage(text, width)`：
**无边框、带背景色**的块（不带「你」标签），**整行铺满**（不缩进、右边不留白），
内部左右 2 格 padding、上下各 1 行背景空白 padding，正文加粗；按终端宽度自动折行
（空白行保留、CJK 双宽正确）。转录层（`bodyLayout`）还在组件上下各加 1 行空白 margin。

吸顶行为对照 pi-affix-prompt（`src/affix-prompt.js` 是它的纯函数状态机，App 渲染时用）：

- **剥落吸顶**：用户消息顶部触到视口上沿后，滚出的部分 1:1「剥落」进顶部的吸顶条；
  完全滚出后吸顶条显示完整消息
- **前进接管**：下一条用户消息触顶即接管，切换时同帧补偿 scrollTop，内容位置不跳
- **后退交回**：滚回上一条（带 takeoverDrop 迟滞，防边界振荡）
- **冷启动锚定**：切会话 / `/reload` 恢复 / `/resume` 后首次派生直接锚定到最后一条
  `start ≤ scrollTop` 的用户消息（`anchorAffixActive`），不会从第一条开始逐帧推进、
  把历史用户消息在顶部挨个闪一遍
- **怪物 prompt**：吸顶条最多占 `bodyRows − 2` 行，保证下面始终有 ≥2 行正文
- 滚动坐标是绝对 scrollTop（`this.scrollTop`）+ `followBottom` 贴底跟随；
  PgUp/PgDn/滚轮/↑↓ 都走 `scrollBy(delta)`，Esc 回到底部

## Markdown 渲染

模型回复按 Markdown 渲染（`src/markdown.js`，解析用 `marked` 的 AST，折行和配色自己算）：

- 标题（h1/h2 青色 + 下划线）、段落、**加粗**、*斜体*、~~删除线~~
- 行内代码（暗色，不加背景）、链接（只显示文字 + 下划线，不显示地址）、列表（有序/无序/嵌套）、引用块
- 代码块（灰、缩进）、表格（`┌─┬┐` 边框 + 按 `:---:` 对齐；超宽时优先压最宽的列，太窄退化成 `表头: 值`）、分隔线

流式输出时逐帧重绘，靠 `text + 宽度` 缓存避免重复解析。没有语法高亮、图片和 HTML 渲染。

```sh
npm run md            # 打印一段混合样例看效果
npm run preview       # 预览里 /resume 那帧带 Markdown 回答
```

## 位图鲸鱼（图形协议）

字符画有天花板；`assets/whale.frames.png.gz` 是 137 帧光栅化后的真位图（768×432，中灰 + alpha，
淡入淡出已烘进 alpha），配 pi-tui 的 `renderImage()` 走 Kitty / iTerm2 图形协议：

```sh
npm run rasterize     # 图集 → 137 帧 PNG（dev/rasterize-whale.mjs）
npm run whale:image   # 只验证编码：能力检测 + renderImage + 删除序列
```

实测（cell 8×18）：100×25 个字符格，单帧 13–25KB base64，序列形如
`\x1b_Ga=T,f=100,q=2,C=1,i=4224,c=100,r=25,…`，结束用 `deleteKittyImage()` 清理。

主界面（启动动画、`/orca`）在 **pi-tui 宿主** 且终端支持 Kitty/iTerm 图形协议时自动走位图；
`DSH_TUI_INK_WHALE_BITMAP=0` 可强制字符版。不支持图像协议的终端仍然走字符版（braille/quad/half/ascii），由 `/fill` 切换。
