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
| `Esc` | 清空输入（弹窗里 = 取消） |
| 审批弹窗 `y` / `n` | 允许一次 / 拒绝 |
| 提问弹窗 `2` 或 `1,3` + `Enter` | 选序号；输入其它文字 = 自定义回答；空回车 = 跳过 |

## 命令

`/help` `/model` `/clear` `/new` `/quit`

## 现在的边界

- 不渲染 reasoning、不做 Markdown、不做语法高亮；长文本只折行。
- 历史只能翻本次进程内的条目，不能 `/resume` 旧会话（没接 `ctx.agents.resume`）。
- 子代理（subagent）的审批会被 `next()` 交出去，最终按「无人应答」处理，工具会失败。
- 没有自动换行的重排缓存，超长会话靠 `MAX_ENTRIES` 截断。
- 只有 `dsh-base` 的 profile 里没有 `ask_user_question` 工具；要让它出现得挂
  `@deepseek-ai/dsh-tool-ask-user`（真实 tui profile 里已有）。

## 结构

```
index.js          插件契约：name / inject / apply + effect disposer
src/term.js       终端持有：alt screen、raw mode、按键解析、还原
src/text.js       宽度/折行/配色（CJK 双宽）
src/app.js        状态机：事件 → 条目、按键 → 调用、渲染、弹窗
cordis.patch.yml  作为 bundle 安装时用的补丁（name 写包名）
dev/patch.yml     实验场 profile 的覆盖层（绝对路径，不改 profile）
dev/overlay-tui.yml  真实 tui profile 的覆盖层（顺便关掉 dsh-tui 行）
dev/preview.mjs   无 TTY 预览 / 渲染回归
dev/run-tui.sh    一键启动
```
