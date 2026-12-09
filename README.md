# dsh-tui-ink

一个长在 DeepSeek Harness 插件树里的终端 UI。不 fork dsh、不新增服务，只是最后一个
接管终端的插件：会话、模型调用、工具执行、审批策略全部仍然由宿主拥有。

## 跑起来

用你真实的 `tui` profile（关掉 dsh-tui-pi，换成这个 UI；profile 本身不会被改）：

```sh
sh dev/run-tui.sh
```

等价于：

```sh
dsh --profile tui --patch "$PWD/dev/overlay-tui.yml"
```

想无 TTY、不花 token 地看界面长什么样：

```sh
npm run preview      # 打印「输入 → 流式 → 工具卡 → 审批 → 提问 → 结束」每一帧
```

## 按键

| 键 | 作用 |
| --- | --- |
| `Enter` | 发送 |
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
 数字直选 · ↑↓ 移动 · ⇥/←→ 切换 · Enter 打开 · Esc 取消
```

- **`!` 强占**：在普通模式下对高亮行执行强占（结束占用进程后恢复）；
- **`/takeover`**（别名 `/steal`、`/force`）打开**同一个 picker**，标题变成「强占」，
  选中任意一行直接走强制接管（等价于原来 `/resume <id> --force` 的逻辑）；
- **鼠标/触摸**：点某一行直接打开，点 Tab 切换，滚轮移动高亮（手机终端开着鼠标模式时可直接点）；
- 数字 `1`–`9`：搜索框为空时**直接打开**对应行（不依赖鼠标时两个按键完成切换）；
- `↑`/`↓` 移动，`PgUp`/`PgDn` 翻页，`Enter` 打开高亮行；
- `Tab` 或搜索框为空时的 `←`/`→` 切换两个 Tab；
- 字母进搜索框（标题/目录/id 模糊匹配），`Backspace` 删除，`Esc` 关闭；
- 状态列显示**写锁占用者**：`本机`（这个 TUI）/ `App`（桌面端）/ `TUI`（另一个终端）/
  `空闲`（没人持有），被占用且正在跑回合时显示 `▶` 前缀；探测方式是用 `lsof` 查
  `<会话>/session.lock` 的持有进程，再按 tty 区分 App 与 TUI，2.5 秒刷新一次；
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

## 会话交接（TUI ↔ App）

DSH 的会话是单写者：`<会话目录>/session.lock` 的内核 flock 由持有进程维持，没有过期。
所以"切换窗口"需要显式让出/接管，本插件提供的机制：

- `/yield`：释放写句柄（dispose agent），TUI 留在会话里变成**只读观察者**（👁 观测中），
  其它窗口立刻可以写入；
- 在选择器里 **Enter 一个被占用的会话**：自动进入只读观测（读句柄不占锁），
  输入的消息先**排队**（状态行显示 🕐 排队 N），并写 `handoff.request.json` 请求交接；
  想直接抢过来就按 `!`（或 `/takeover`）；
- 交接成功的条件：持有者释放锁（App 里切走该会话、关闭 App，或另一个 TUI 执行 `/yield`/退出），
  一旦锁空闲，TUI 每 600ms 重试 `agents.resume`，成功后自动接管并把排队消息按顺序发出；
- `DSH_TUI_INK_IDLE_YIELD=60`：空闲 N 秒自动让出（默认关闭），让 App 随时能写；
- 退出 TUI 时自动释放（dispose）并清掉交接痕迹。

`role: peer`（可选，挂在桌面 profile 上）是同一插件包在 App 进程里的另一种模式：
它不碰终端，只盯着活着的会话有没有交接请求，并尝试释放写锁；释放能力取决于
DSH 是否暴露"按会话释放"的 API（见 `src/peer.js` 注释），拿不到就写 ack `needs-ui`，
TUI 会提示"在 App 里切走该会话"。

## 渲染宿主（pi-tui）

默认由 `@earendil-works/pi-tui` 接管终端：alt-screen、raw mode、resize、**差分渲染**
（只重写变化的行，用 CSI 2026 原子刷新）都交给它；我们只提供一个 `Component`，
把 `renderFrame()` 的结果按行返回。同样的操作在 pty 里对比，输出字节从 366KB 降到 141KB。

```
DSH_TUI_INK_RENDER=legacy sh dev/run-tui.sh   # 退回手写终端层（对照/排障用）
```

下一步迁移（未做）：用 pi-tui 的 `Editor` 替换自写输入框与选区，用 `Image` 组件显示位图鲸鱼/工具结果图片。

## `/` 命令与 `@` 文件补全

输入框里键入 `/` 或 `@` 会在**卡片上方**弹出候选（最多 5 行，选中项高亮）：

```
 ≫ dsh-tui-ink · master* · ctx 12k/1M 3%
 → help        显示命令
   model       当前模型
   resume      恢复历史会话
   reload      热重载插件
 ╭────────────────────────────────────╮
 │ ❯ /he                              │
 ╰────────────────────────────────────╯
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

`/help` `/model` `/clear` `/new` `/resume` `/reload` `/orca` `/style` `/aspect` `/fill` `/quit`

`/resume` 打开会话选择器（全屏 modal，两个 Tab + 模糊搜索 + 更新时间排序）：
选中后读历史重放转录，再 `ctx.agents.resume` 接上 agent，之后可以接着聊。
被别的窗口占用时会自动转成只读观测+排队；`!` 或 `/takeover` 可以强占。

`/reload` 触发宿主 HMR 原地重载插件；重载前会把当前会话写进 `$DSH_HOME/tui-ink-reload.json`，
新实例启动时读到就自动 `/resume`，所以热重载**不丢对话**。

`/orca`（别名 `/whale`）随时把虎鲸动画放一遍：5.7 秒、盖住正文，播完自动回到会话；`Esc` 可以打断。

`/aspect` 校准字符格子的高宽比：不带参数会画一个 20 列的「方块」并注明来源，看起来不是正方形就 `/aspect 2.4` 这样调。

启动时会自动测量：向终端发 CSI `16t`（字符格像素尺寸）和 `14t`（窗口像素尺寸），
收到回报就按 `行高/字宽` 算出真实比例；终端不应答就退回默认 2.6。`/aspect` 手调或
`DSH_TUI_INK_CELL_ASPECT=2.4` 会锁定，不再被自动测量覆盖。

## 首页鲸鱼

启动时在空白区自动播一次（水印模式，不盖正文）；`/orca` 是手动全屏播放（splash 模式，盖住正文，结束自动恢复）。素材是 dsh 网页版首页那只虎鲸，5.71 秒，137 帧。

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

- 不渲染 reasoning、不做 Markdown、不做语法高亮；长文本只折行。
- 历史只能翻本次进程内的条目，不能 `/resume` 旧会话（没接 `ctx.agents.resume`）。
- 子代理（subagent）的审批会被 `next()` 交出去，最终按「无人应答」处理，工具会失败。
- 没有自动换行的重排缓存，超长会话靠 `MAX_ENTRIES` 截断。
- 只有 `dsh-base` 的 profile 里没有 `ask_user_question` 工具；要让它出现得挂
  `@deepseek-ai/dsh-tool-ask-user`（真实 tui profile 里已有）。

## 热重载（开发期）

宿主的 `hmr` 服务支持模块级热替换，我们的插件只要被它监听就能原地重载：

```sh
sh dev/run-tui.sh        # 已带 dev/hmr.yml（把本目录加进 hmr 的监听 root）
# 改完源码保存 → 插件被卸载并重新 apply，终端交还再接管
/reload                  # 也可以手动触发（等价于碰一下入口文件的 mtime）
```

实测（真 pty）：改 `app.js` 后抓到 `alt-screen 退出 → 重新进入`，欢迎行的 build 戳从 `11:21` 变成 `11:23`。

限制：

- 重载 = 插件重建，**内存里的对话内容会丢失**（session 在磁盘上，但还没接 `/resume`）；
- 正在跑的回合会被取消（agent handle 被 dispose）；
- 屏幕会闪一下（还终端 → 重新进 alt screen）；
- 只在开发启动（带 `hmr.yml`）时生效，生产安装不需要。

## 结构

```
index.js          插件契约：name / inject / apply + effect disposer
src/term.js       终端持有：alt screen、raw mode、按键解析、还原
src/text.js       宽度/折行/配色（CJK 双宽）
src/app.js        状态机：事件 → 条目、按键 → 调用、渲染、弹窗
src/whale.js      鲸鱼播放器：按时间轴取帧（137 帧 / 24fps）
cordis.patch.yml  作为 bundle 安装时用的补丁（name 写包名）
dev/patch.yml     实验场 profile 的覆盖层（绝对路径，不改 profile）
dev/overlay-tui.yml  真实 tui profile 的覆盖层（顺便关掉 dsh-tui 行）
dev/preview.mjs   无 TTY 预览 / 渲染回归
dev/run-tui.sh    一键启动
```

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

不支持图像协议的终端仍然走字符版（braille/quad/half/ascii），由 `/fill` 切换。
