# 所有权 · 观测 · 排队

> **dsh-tui-ink 的核心模型。**
> 一个会话同一时刻只有一个写者，但可以有很多观察者。
> 任何窗口想写，先说一声、排队、等对方把手里的回合跑完自然让出——
> **不抢、不断、不丢消息。** 这台 TUI 就是围着这套思路建的。

## 1. 为什么是这三件事

DSH 的会话是**单写者**：`<会话目录>/session.lock` 的内核 flock 由持有它的写句柄（Agent）维持，
没有过期时间。写者能往日志里追加事件、能跑回合；不持有锁的人不能写。

常见的多窗口用法会撞上这个约束：一个窗口正在跑，另一个窗口也开了同一个会话，
第二个人看得到但打不了字；或者想做「抢过来」，但强占会打断对面正在跑的回合，
两边的 UI 状态也会不一致。

所以 dsh-tui-ink 不做 takeover，而是把「切换窗口」做成一套协商协议：

1. **打开/切换会话 = 观测**（只读跟随，不占锁）
2. **观测窗口里输入消息 = 先排队，再请求所有权**
3. **当前持有者跑完自己这一轮，再让出**（绝不中途打断）
4. **拿到所有权后排空队列、把消息发出去**

所有权（唯一写者）是硬约束，观测（只读跟随）是默认态，排队（意图不丢）是两者之间的桥。

## 2. 三个概念

### 2.1 所有权（owner）

- 唯一的硬约束是 `session.lock` 的内核 flock。内核只允许一个写句柄；写者之外的
  `agents.resume` 会得到 `session/writer-held`（DSH 的 `SessionAlreadyOwnedError` 映射）。
- `handoff.*.json` 只是「请让一下」的邮差，**永远不裁决所有权**。
  文件丢了、写坏了，最多少一次自动让出，会话本身仍然能打开、能观测。
- TUI 侧状态：`this.owner === true`，同时 `this.agent !== null`（拿到的是 live Agent 的写句柄）。
  底栏不显示「◉ 观测中」就是持有者。

### 2.2 观测（observing）

- 读句柄 `sessionPersistence.open(id, 'read')`。**读句柄不碰 `session.lock`**，不占所有权。
- 先 `sessionQuery.readSession(id)` 全量重放历史，之后每 250ms 用 `readHandle.read(cursor, 200)`
  跟读日志增量（`pollObserved`）。重放与实时走同一套事件处理器，画面一致。
- 状态：底栏 `◉ 观测中`。观测中本地斜杠命令（`/theme`、`/help` 等）照常执行，不会为此去拿所有权。
- 所有**状态型提示**（`只读观察 <id> · … · 历史 N 条`、`已获取会话所有权…`、`占用者正在收尾…` 等）
  显示在**输入框下方的底栏**（短状态提示，8s 后自动回到统计行），不写进转录正文；
  转录里只留 用户 / 助手 / 思考过程 / 工具 的内容。
- 被让出/被外部释放的窗口自动转观测，游标取 `session.seq + 1`，**不会重复重放历史**。

### 2.3 排队（pendingQueue）

- 观测中提交普通消息时：`push('user', text)` 乐观渲染（就是用户打的那句话立即出现），
  然后把文本放进 `pendingQueue`，底栏显示 `◷ 排队 N`，同时启动所有权获取。
- 拿到所有权后 `flushQueue()` **按顺序** `deliver(text)`；
  已经渲染过的 user 消息不会重复出现。
- 因「对方正在收尾」而等待时，会 push 一条说明（`占用者正在收尾当前回合…`）。
- 切换会话 / 新建 / 让出时 `resetAgent()` 会 `stopTakeover()` 清请求文件并丢弃旧会话未发出的排队消息
  （队列属于那一次所有权尝试，不能带进别的会话）。

## 3. 状态机

```
                 ┌────────────────────────────────────┐
                 │ observing（只读；不占锁）             │
                 │ ◉ 观测中 · 可输入（入队→请求所有权）   │
                 └───────┬────────────────────▲───────┘
   输入普通消息（入队）    │                    │ /yield · agent/disposed
                         ▼                    │ · 被 App 端请求让出
                 ┌────────────────────────────────────┐
                 │ acquiring（每 150ms 重试）           │
                 │ handoff.request.json → agents.resume│
                 └───────┬────────────────────┘
                         │ 拿到写句柄
                         ▼
                 ┌────────────────────────────────────┐
                 │ owner（写锁持有者；Agent live）      │
                 └────────────────────────────────────┘
```

状态由 `owner` / `observing` / `pendingQueue.length` / `takeoverTimer` 几个字段表达，
没有单独的状态枚举。`owner=true` 与 `agent!==null` 同时为真；`observing=true` 与 `agent===null` 同时为真。

**启动 / 切会话（`/resume`、选择器）默认进入观测。** `/reload` 例外：重载前如果自己是持有者，
重载标记（`~/.dsh/tui-ink-reload.json`，`{ sessionId, owner }`）的 `owner=true` 会让新实例在
`watchSession` 恢复之后自动 `acquireOwnership()` 拿回写锁，不会停在「观测中」。

## 4. TUI 请求所有权（TUI → 当前持有者）

`src/app.js` 的 `acquireOwnership()`：

1. 写 `handoff.request.json = { from: 'ui', pid, at }`，并删掉旧的 `handoff.ack.json`。
2. 每 **150ms** 试一次 `ctx.agents.resume({ resumeSessionId: id, ... })`。
   内核说「还被占着」时读 ack：
   - `waiting` → 提示「占用者正在收尾当前回合，结束后会让出会话…」
   - `needs-ui` → 提示「占用者不能自动让出：在占用窗口里切走该会话，或关掉它之后会自动获取所有权」
   - 5 秒还没有任何回应 → 提示可能要对方装 peer 插件。
3. 成功：停轮询、清 request/ack、`stopObserving()`，接上 `handle/agent/session`，`owner = true`；
   提示「已获取会话所有权，开始发送消息」；`flushQueue()`。
4. 轮询期间切了会话：取消这次获取、清文件，并把刚拿到的 handle dispose 掉。
5. 放弃/切会话：`stopTakeover(id)` 清 timer + request/ack。

**只有普通消息会触发获取所有权**；`/` 开头的本地命令照常本地执行。

## 5. 持有者怎么让出（peer 协议）

前提：持有会话的那个 host 里要加载同一插件的 `role: peer` 模式（desktop profile、ink profile 都加了这行）：

```yaml
- insert:
    - id: dsh-tui-ink-peer
      name: dsh-tui-ink
      config:
        role: peer
```

peer 不碰终端。它做两件事：

### 5.1 响应 TUI 的请求

每 **150ms** `scan()`：`ctx.agents.list()` 里的 live agent + 该会话目录的 `handoff.request.json`。
忽略 `from !== 'ui'`、自己 pid、同一个 `at` 已处理过、或正在处理中的请求。

- **正在跑回合**（`agent.status === 'running'`）：写 `ack { status: 'waiting' }`，
  然后 `agent.whenIdle()` 等它自然结束（同时盯着 request 文件：被撤回就立刻放弃等待、保留会话）。
- 空闲 / 回合结束：记下 `nextSeq = agent.session.seq`，然后 `tryRelease(agent)` 释放**仅这一个会话**：
  1. `sessionController` 上若以后出现 `close/release/abandon/dispose` → 直接调；
  2. `session.detach()`（老版本 API）；
  3. 当前 DSH 0.3.x：找到并只 dispose 该 agent 的 Cordis 生命周期 effect
     （`agentLoop.lifecycle(<id>)` / `agentLoop.scope(<id>)`）—— App Host 不退出，其他会话不受影响。
- 成功 → 写 `ack { status: 'released' }`，删请求；TUI 的 `resume` 随即成功。
  失败 → `ack { status: 'needs-ui' }`，TUI 提示先把占用窗口切走/关掉。

### 5.2 反向：App 端想输入（App peer → TUI）

App 的 `session.prompt` / resume 最终走 `sessionController.agents.resolveAgent`，被 TUI 持有时
内核返回 `session/writer-held`。desktop host 的 peer `installAppInputHook()` 拦截这个结果：

- 写 `handoff.app-request.json`，之后每 **120ms** 重试一次 `original resolveAgent`（上限 10 分钟）。
- TUI 每 150ms `maybeYieldToApp()` 看 app-request：
  - 不是 owner / 没有 agent → 忽略
  - `status === 'running'` → 写 `handoff.app-ack.json { status: 'waiting' }`，等下一轮（回合结束后再让）
  - 空闲 → 写 `ack { status: 'released' }` → `yieldSession()`（释放写句柄、转观测）
- peer 下一次 `resolveAgent` 成功 → 把结果照常返回 → App 的输入自然接上。
- 4 秒内没收到 ack → peer 放弃等待，原样返回 `writer-held`（App 前端弹「当前会话已被占用」）；
  TUI 侧撤回请求（切会话/退出）时 peer 也会立刻停止等待。

只有装了 peer 的那一端才能「回应请求」；没有 peer 的另一端仍然可以看、可以等它释放，只是不会自动让。

## 6. 文件协议

都在 `<会话目录>`（`~/.dsh/sessions/<workspace>/<session-id>/`）里，路径/读写工具在 `src/handoff.js`：

| 文件 | 写方 | 内容 | 读方 |
| --- | --- | --- | --- |
| `handoff.request.json` | TUI | `{ from: 'ui', pid, at }` | 持有者 peer（每 150ms） |
| `handoff.ack.json` | 持有者 | `{ by: 'peer' \| 'ui', status: 'waiting' \| 'released' \| 'needs-ui', at }` | TUI 的 acquire 轮询 |
| `handoff.app-request.json` | App peer | `{ from: 'app', pid, at }` | TUI（每 150ms） |
| `handoff.app-ack.json` | TUI | `{ by: 'tui', status: 'waiting' \| 'released', at }` | App peer 的轮询 |

语义：

- `pid` 用来忽略自己写的请求；`at`（毫秒时间戳）是 scan 的去重键：同一个 `at` 只处理一次。
- **请求文件存在 = 还在请求**；文件消失 = 撤回请求。等待中的一侧看到消失就停止等待、不释放。
- 成功交接后由请求方删除 request/ack；切会话、`clearHandoff()`、退出时也会清。
- 判定所有权只看 kernel flock；没有文件也不影响会话能打开、能观测（只是没人自动让出）。

## 7. 不变量（实现时必须守住）

1. **一个会话同一时刻只有一个写者**；不做「强抢」。
2. **不打断正在跑的回合**：持有者收到请求时 `running` → ack `waiting` → `whenIdle()`。
3. **让出只放一个会话**：dispose 该 agent 的生命周期 effect；host 不退出、别的不受影响。
4. **消息不丢、不重**：观测里输入 → 立即乐观渲染进转录 + 入队 → 拿到所有权后只 `deliver`，不再次 `push`。
5. **切换 / 退出 / reload** 清 request/ack、停轮询；reload 时按 marker 的 `owner` 恢复所有权。
6. **自己发出的请求不能把自己释放**（按 pid 排除）。
7. **被让出 / 被释放 → 立即转观测**，游标 = `session.seq + 1`；不重放历史。
8. **观测永远不写日志**；本地 slash 命令不触发获取所有权。
9. 手动 `/yield`、`DSH_TUI_INK_IDLE_YIELD=N`（空闲自动让出，默认关）、退出，都是释放写句柄并留在观测。
10. App peer 拦截 `resolveAgent` 拿到的所有权，与 TUI 的 acquire 是**同一把锁、同一套请求/ack 文件语义**。

## 8. 观察者不止一个：App 端的 watch 桥

TUI 持有写锁、桌面 App 又开着同一个会话时，App host 里没有 live agent，客户端只能走冷读：
冷读会给未闭合回合补一条合成的 `turn/end interrupted`（App 画成红色「任务已停止」），
`api-session/removed` 还会让 App 把会话从侧栏删掉、输入框设为 `removed=true`。

desktop host 的 peer（`src/peer.js`）因此替 App 做「代读」：

- **`patchFollowForWatch` / `patchObservationForWatch`**：App 打开一个被别的进程持锁的会话时
  （`lsof session.lock`）把它标进 `watched`：
  - 观测读取包装：截掉 `persistedEventCount` 之后合成的 interrupted closers，
    `cursor` / `projections.asOfSeq` 对齐到最后一条已落盘事件；
  - `webController.follow` 包装：等原始的 snapshot 帧出来，**用 `snapshot.cursor + 1`**
    作为桥接起点（与客户端 journal 的 `nextExpectedSeq` 严格对齐，避免 `session event stream skipped seq`
    把会话打成加载失败）。
- **事件桥**：`sessionPersistence.open(id, 'read')` 只读句柄，每 200ms 读增量，
  `ctx.emit('session/event', { id }, event)` 到 host 总线；`turn/start` / `turn/end`
  同步 `api-session/status`，`session/title` / `turn/end` 后重发 summary。
- **重新挂回列表**：释放后客户端收到 `api-session/removed` 会 `removed=true`、侧栏条目消失。
  peer 在 `tryRelease` 之前用 `summaryFor(agent.session)` 抓一份 live summary，释放成功后
  同步 `api-session/added`（`agentAvailable:false, running:false`）把会话加回来；
  随后 `startWatch(id, nextSeq)` 从释放前的 `session.seq` 续桥接。
  `republishSummary` 调用 `sessionController.list(signal)`（只收一个 signal，
  **直接返回 summary 数组**，兼容 `{items}` 形态），再 emit `api-session/added`。
- **App 在 watch 态也能输入**：同 §5.2，prompt 撞 `writer-held` → app-request → TUI 让出 →
  App 拿到写锁；`isLiveHere` 为真后桥接自动停止，恢复原生 live 路径。
- 限制：只桥接**落盘**事件（没有逐 token 的 `assistant-stream`）；projections 靠 summary 刷新；
  用的都是 DSH 内部钩子（`sessionQuery._observations`、`sessionController.agents`、
  `webController.follow`、Cordis 生命周期 effect），DSH 升级可能失效 → 退化为冷读。

## 9. 实现注意（踩过的坑）

- **peer 的补丁要等 `sessionController` 就绪再装**：插件自己的 `inject` 只有
  `profileContext` + `agents`，apply 时 `ctx.get('sessionController')` 可能还是 `undefined`
  （`webController` 也还没挂）。用 `ctx.inject(['sessionController'], (scope) => {...})`
  在服务真正可用时再 `installAppInputHook()` / `patchObservationForWatch()` / `patchFollowForWatch()`；
  只装一次（`ctx.get`）会「时好时坏」——表现为 App 输入直接弹「当前会话已被占用」。
- **`list(signal)` 的签名**是运行时事实：只接收 signal、返回数组（不是 `{items}`）。
  调用成 `list({}, signal)` 会因 `signal.throwIfAborted` 不存在而抛 TypeError（被 catch 静默吞掉）。
- **follow 起点必须用 snapshot 的 cursor+1**（不是另开一次 `observeSession` 的 cursor）：
  两次读之间 TUI 还在持续写日志，中间空出的 seq 会让客户端 journal 报 skipped seq，
  App 的会话页面直接红色加载失败——看起来就像「对话丢了」。
- **reload 恢复**：`/reload` 前写 `{sessionId, owner}` 标记；新实例 watchSession 后如果
  `owner===true` 自动 acquireOwnership；恢复期间 `restoring` 抑制 welcome 卡片和鲸鱼重播，
  并给 affix 吸顶做 `needsAnchor` 冷启动锚定（否则会逐帧闪历史用户消息）。
- **`sessionControllerImpl()`** = `ctx.reflect?._getImpl?.('sessionController', false) ?? ctx.get('sessionController')`；
  另有 `agentLoop.lifecycle(<id>)` 的 disposer 兜底释放。
- 重载标记 `~/.dsh/tui-ink-reload.json`；主题/ spinner 偏好分别在 `~/.dsh/tui-ink-theme.json`、
  `~/.dsh/tui-ink-spinner.json`（与本协议无关）。

## 10. 代码地图

| 文件 | 负责 |
| --- | --- |
| `src/app.js` | TUI 侧：`submit`（观测中入队）、`acquireOwnership` / `stopTakeover` / `flushQueue`、`yieldSession`、`maybeYieldToApp`、`startObserving` / `pollObserved`、`owner`/`observing` 状态、`agent/disposed` 回退观测、reload marker 恢复、`/yield` |
| `src/handoff.js` | 四个 handoff 文件的路径 + readJson/writeJson/removeFile |
| `src/peer.js` | 持有者侧：`scan`(150ms)、`tryRelease`、`releaseViaLifecycleEffect`、`waitForIdleOrWithdraw`、`waitForTuiYield` / `installAppInputHook`、watch 桥（`patchObservationForWatch`、`patchFollowForWatch`、`startWatch`、`republishSummary`、sync added）、`ctx.inject` 延迟安装 |
| `index.js` | `config.role === 'peer'` → `applyPeer`；否则是 TUI（`InkApp` + `PiHost`） |
| `README.md` | 使用说明；「会话交接」一节对本文有摘要 |

时限一览（都对就绪性没影响，只是「多久回一次头」）：

| 位置 | 间隔 / 超时 |
| --- | --- |
| TUI `acquireOwnership` 重试 `agents.resume` | 150ms；无回应 5s 后提示 |
| TUI `maybeYieldToApp` 看 app-request | 150ms |
| peer `scan` 看 request | 150ms |
| TUI `pollObserved` 读日志增量 | 250ms |
| peer watch 桥 `tick` | 200ms |
| peer `waitForTuiYield` 重试 resolveAgent | 120ms；4s 无 ack 放弃；总上限 10min |
| peer `waitForIdleOrWithdraw` 轮询请求是否被撤回 | 100ms |

## 11. 验证（`.lab/`）

- `two_tui_v2.py` — 两个 TUI 之间完整往返交接（含队列）
- `latency.py` / `yield-latency.py` — 交接延迟实测（轮询收紧后 acquire ≈0.24–0.36s，之前 0.66/0.67s）
- `tui-yield-to-app-test.py` / `app-peer-hook-test.mjs` — TUI 让给 App、App 输入触发 writer-held 恢复
- `app-watch-bridge-test.mjs` / `app-watch-follow-test.mjs` — App watch 桥、去掉假 interrupted、
  snapshot cursor+1 对齐
- `reload-ui-test.py` / `reload-screen.py` / `reload-lock-test.py` — reload 无欢迎卡片闪、恢复所有权、
  能重新拿到写锁

## 12. 已知边界

- 对方**没有装 peer**（比如一个普通的 DSH/另一台 TUI）时没人回应请求：
  只能等那个窗口自己 `/yield`、切走或关闭；TUI 5 秒后提示，peer 侧可能回 `needs-ui`。
- desktop App 的 profile 里必须加 peer 的 insert 行，App 才能被 TUI 请求让出、也才能在 App 输入时反向请求。
- 全部依赖 DSH 0.3.x 的内部钩子；升级可能失效 → 退化为冷读（能看，实时事件要等重新加载）。
- watch 桥只有落盘事件，没有逐 token assistant 流式；projections 只在 turn/end、title 后刷新。
- 同一时刻只有一个写者：两个窗口「都想跑」时只能一个跑、另一个排队等；这不是并发执行模型。
