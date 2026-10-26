/**
 * 无斜杠中文命令面（v1.0.7-hotfix14）
 *
 * 为什么要有这个东西：用户要「破甲 状态」这种**全中文、不带斜杠**的用法。
 * 走宿主命令面做不到 —— `@deepseek-ai/dsh-commands` 的两处契约写死了：
 *
 *   - `lib/index.js:78`  `const COMMAND_NAME = /^[a-z][a-z0-9_-]*$/u;`
 *   - `lib/index.js:103` `const match = /^\/([a-z][a-z0-9_-]*)(?=$|[\t\n\r ])/u.exec(line);`
 *
 * 即：斜杠必须有，命令名只能 ASCII 小写字母开头，`/破甲` 永远注册不上。
 * 唯一的出路是**根本不走命令面**：把「整条消息就是一条中文命令」在
 * `agent/pre-step` 这一层拦下来，就地生成回执写进会话，再 `{kind:'reject'}`
 * 把这一步吞掉 —— 模型完全看不到这条消息，也就不存在「它愿不愿意照做」。
 *
 * 三个必须先说清的前提（都是读宿主源码确认的，不是猜的）：
 *
 *   1. `agent/pre-step` 是 **waterfall**（`dsh-agent-loop/lib/index.js:911`），
 *      payload 是 `{ messages, turn, step, signal }`；返回 `{kind:'reject'}` 会被
 *      调用方 `:954-958` 当成「这一步被挡下」→ turn 结束。默认实现是
 *      `() => Promise.resolve({ kind:'enter', messages })`，所以**任何不是命令的
 *      消息都必须原样 `next()`**，否则会把正常提问一起吞掉。
 *   2. 官方的同款写法在 `@deepseek-ai/dsh-hooks-claude-code/lib/index.js:232-247`
 *      （`UserPromptSubmit` 命中 deny 就 `return { kind: 'reject' }`）。
 *   3. 回执要靠 `session.append('assistant/message', {...}, { surfaceOp: 'append' })`
 *      （宿主自己也是这么发的：`dsh-agent-loop/lib/index.js:1144`）。
 *      `assistant/message` 是 surface-eligible 类型，**没有 `surfaceOp` 会直接抛**
 *      （`dsh-session/lib/index.js:304`）。合成出来的消息会进模型可见面
 *      （`dsh-session/lib/index.js:221`），下一轮模型能看到这段状态文本 —— 这是
 *      可接受的小副作用，换来的是「回执不经过模型」。
 *
 * ★ 顺序是刻意的：**先把回执写进会话，写成功了才 reject**。
 * 反过来的话，一旦 append 抛异常（会话重入保护 / 非 JSON 可序列化 / 宿主版本差异），
 * 用户就会看到「命令被吃掉、却什么都没回」—— 正是这个项目栽过四次的静默失效。
 * 现在的行为是：写不进去就 `next()`，让模型照常回答 —— **退化，但不静默**。
 *
 * 触发条件故意收得很窄（`lib/command.js` 的 `matchChatCommand`）：整条消息只有
 * 「破甲」或「破甲 + 子命令」，多一个字都不拦。「破甲插件挺好」这种正常句子
 * 不会被吞。
 *
 * ==========================================================================
 * ★★ hotfix15：**回执不能是一条光杆 `assistant/message`** —— 实测崩过。
 *
 * 症状（用户 m02911 贴的原话）：
 *   历史加载失败：failed to project session "session-7bb0cff1-…":
 *   Cannot read properties of undefined (reading 'length')（gateway/internal）
 *
 * 根因链（三段都能对上，不是猜的）：
 *   1. 宿主打开会话时跑投影，`dsh-token-meter/lib/index.js:392`
 *      `usageOf()` → `lastAssistantStreamChunk(event.data.stream, "usage")?.usage`；
 *   2. `dsh-llm/lib/index.js:1412` `for (let index = stream.length - 1; …)`
 *      —— `stream` 是 undefined 时正是 `reading 'length'`；
 *   3. 我 hotfix14 那条回执**故意没写 `stream`**（当时误判「宿主只校验 surfaceOp」），
 *      于是打开会话必崩。抛错被 `dsh-session-query/lib/index.js:391` 包成
 *      `SESSION_QUERY_CORRUPT_SESSION` 上报给前端。
 *
 * 还差一环：就算补上 `stream`，`dsh-token-meter/lib/index.js:766` 会接着抛
 *   `token meter: assistant/message at seq N has no matching step/start event`
 * —— 因为 `agent/pre-step` 返回 `{kind:'reject'}` 时（`agent-loop.js:958-961`），
 * 宿主**根本没走到 `:968` 的 `step/start`**。拒绝的代价是：这一步的四个事件
 * 全部要我们自己补。
 *
 * 宿主正常情况下一个 step 的完整序列（`dsh-agent-loop/lib/index.js`）：
 *   :968  `session.append("step/start", { turn, step })`
 *   :1061 `session.append("user/message", message, { surfaceOp: "append" })`  ← 每条
 *   :1144 `session.append("assistant/message", { turn, step, message, …usage, stream: live.stream }, { surfaceOp: "append" })`
 *   :992  `session.append("step/end", { turn, step })`
 *
 * ⇒ 我们的回执必须**照抄这四步**：`step/start` → `user/message`（把用户那句
 * 命令本身补回日志，否则用户气泡在历史里凭空消失）→ `assistant/message`
 * （`stream` 必须是数组，空数组即合法）→ `step/end`。
 * `stream` 的真实语义是「这条消息的流式分片记录」，`[]` = 没有分片，
 * 宿主自己的 `assistantStreamFirstTokenTime([])`/`assembleAssistantStream([])`
 * 都能吃；空数组同时满足 `dsh-session/lib/index.js:1169` 的
 * `Array.isArray(data.stream)`。
 *
 * 拿不到 `turn`/`step` 就**直接抛**（调用方会 `next()` 放行给模型）——
 * 宁可不拦这一句，也不许往会话里写一条会让会话打不开的记录。
 * ==========================================================================
 */

import { randomUUID } from 'node:crypto'

/** 回执消息的 source 标记 —— 用来把它和真模型的回答区分开。 */
export const CHAT_COMMAND_REPLY_SOURCE = Object.freeze({ provider: 'pojia', model: 'chat-command' })

/** 一个会话同时只能有这么多条回执在飞（防呆，正常不会用到）。 */
export const MAX_REPLIES_PER_TURN = 4

/** 把异常说成一行（日志里不刷屏）。 */
function describeError(error) {
  return error instanceof Error ? error.message : String(error)
}

/**
 * 取一条消息的全部可见文本。
 *
 * 宿主自己的 `textOf`（`dsh-agent-loop/lib/index.js:222-224`）只认
 * 「content 恰好一个 text 块」，助手回答带工具块时它返回 undefined。
 * 这里拼接全部 text 块；**只要出现非 text 块（图片 / 文件 / 工具调用）就返回
 * `null`** —— 那种消息一定不是一条纯文字命令，不该被拦。
 *
 * @param message - 候选消息。
 * @returns 文本；不是「纯文本消息」时返回 `null`。
 */
export function messageTextOf(message) {
  const content = message?.content
  if (!Array.isArray(content) || content.length === 0) return null
  let text = ''
  for (const block of content) {
    if (block === null || typeof block !== 'object' || block.type !== 'text' || typeof block.text !== 'string') return null
    text += block.text
  }
  return text
}

/**
 * 从一步的输入批里找中文命令。
 *
 * 规则（宁可漏拦，不可误吞）：**批里每一条 user 消息都必须是命令**，
 * 只要有一条不是（正常提问、图片、别的插件塞进来的上下文），整批交给模型。
 * 一条 user 消息都没有时返回 `null`。
 *
 * @param messages - `agent/pre-step` 的 `messages`。
 * @param match - `(text) => ({rawInput} | null)`，一般传 `matchChatCommand`。
 * @returns `{rawInput}` 或 `null`。
 */
export function findChatCommand(messages, match) {
  if (!Array.isArray(messages) || messages.length === 0) return null
  if (typeof match !== 'function') return null
  let hit = null
  for (const message of messages) {
    if (message?.role !== 'user') continue
    const text = messageTextOf(message)
    if (text === null) return null
    const parsed = match(text)
    if (parsed === null || parsed === undefined) return null
    hit = parsed
  }
  return hit
}

/**
 * 造一条合成助手消息（不 import `@deepseek-ai/dsh-llm`：那是宿主包，
 * 本仓库解析不到 —— `ERR_MODULE_NOT_FOUND`。宿主 `createAssistantMessage`
 * 做的事就是 `{ role:'assistant', content, source:{kind:'model', ...source} }`
 * 外加一个 `randomUUID()` 当 id，见 `dsh-llm/lib/index.js:37/70`）。
 */
export function createChatReplyMessage(text) {
  return {
    id: randomUUID(),
    role: 'assistant',
    content: [{ type: 'text', text }],
    source: { kind: 'model', ...CHAT_COMMAND_REPLY_SOURCE },
  }
}

/**
 * 把回执写进会话 —— **一次写完整整一个 step**（原因见文件头 hotfix15 段）。
 *
 * 写入顺序与宿主一模一样（`dsh-agent-loop/lib/index.js:968/1061/1144/992`）：
 *
 *   step/start {turn, step}
 *   user/message <用户那句命令>      × N（只写 role==='user' 的）
 *   assistant/message {turn, step, message, stream: []}   ← surfaceOp: 'append'
 *   step/end {turn, step}
 *
 * `stream: []` 不是可选项：`dsh-token-meter/lib/index.js:392` 会把它交给
 * `dsh-llm/lib/index.js:1412` 的 `lastAssistantStreamChunk()`，该函数第一行就是
 * `stream.length` —— 少这个字段，用户下次打开这个会话就是「历史加载失败」。
 *
 * @param agent - `agent/pre-step` 的 agent（要它的 `session`）。
 * @param position - `{ turn, step }`，直接取 `agent/pre-step` payload 的同名字段。
 * @param text - 回执正文（非空）。
 * @param options.messages - `agent/pre-step` 的 `messages`（用户那句命令就在里面，
 *                           要补写成 `user/message` 才能进历史）。
 * @returns 实际按顺序写进去的事件类型名数组（自检拿它断言顺序）。
 * @throws 取不到 session / 没有 append() / 缺 turn·step / 宿主校验不通过 —— 调用方必须 catch。
 */
export function appendChatReply(agent, position, text, options = {}) {
  const session = agent?.session
  if (session === null || session === undefined) throw new Error('取不到 agent.session')
  if (typeof session.append !== 'function') throw new Error('这个宿主的 session 没有 append()')

  const turn = position?.turn
  const step = position?.step
  if (!Number.isSafeInteger(turn) || !Number.isSafeInteger(step)) {
    throw new Error('agent/pre-step 没给 turn/step，写不出一个完整的 step')
  }

  const messages = Array.isArray(options.messages) ? options.messages : []
  const appended = []

  session.append('step/start', { turn, step })
  appended.push('step/start')

  for (const message of messages) {
    if (message === null || typeof message !== 'object') continue
    if (message.role !== 'user') continue
    session.append('user/message', message, { surfaceOp: 'append' })
    appended.push('user/message')
  }

  session.append(
    'assistant/message',
    {
      message: createChatReplyMessage(text),
      turn,
      step,
      /* ★ 空数组 ≠ 可有可无：见文件头「hotfix15」与上面 @throws 段。 */
      stream: [],
    },
    { surfaceOp: 'append' },
  )
  appended.push('assistant/message')

  session.append('step/end', { turn, step })
  appended.push('step/end')

  return appended
}

/**
 * 挂上无斜杠中文命令。
 *
 * @param ctx - 插件的 ctx（只需 `on()`）。
 * @param options.run - `(rawInput, { agent }) => {kind, text}`；一般直接给
 *                      `index.js` 里那个 `handleCommand` 包一层（它已经返回 `{kind,text}`）。
 * @param options.match - 可替换的匹配函数，默认 `matchChatCommand`。
 * @param options.log - 成功挂载时的信息出口（`log.info` 形态）。
 * @param options.warn - 告警出口（`log.warn` 形态）；不传就退回 `log`。
 * @param options.onReply - 可选：回执写成功后的回调（给 GUI / 统计用）。
 * @returns 句柄 `{ options, stats, snapshot(), detach() }`（永远返回，挂不上也不抛）。
 */
export function attachChatCommand(ctx, options = {}) {
  const {
    run = null,
    match = null,
    log = () => {},
    onReply = null,
    enabled = true,
  } = options
  /* 成功走 info、失败走 warn —— 这个项目里「告警」是有意义的信号（自检会断言
   * 一次正常装配不许产生任何告警），挂载成功混进 warns 会把那个信号淹掉。 */
  const warn = typeof options.warn === 'function' ? options.warn : log

  const stats = {
    attachedAt: new Date().toISOString(),
    commands: 0,
    replies: 0,
    fellBack: 0,
    errors: 0,
    lastAt: null,
    lastInput: null,
    lastAction: null,
    lastError: null,
    /** 上一次回执按顺序写进去的事件类型名（形状自检用）。 */
    appended: [],
  }

  const handle = {
    options: { enabled, hasRun: typeof run === 'function', hasMatch: typeof match === 'function' },
    stats,
    lastReply: null,
    snapshot() {
      return { ...stats, lastReply: handle.lastReply }
    },
    detach() {
      if (typeof unsubscribe === 'function') {
        try {
          unsubscribe()
        } catch (error) {
          stats.errors += 1
          stats.lastError = describeError(error)
        }
      }
      unsubscribe = null
    },
  }

  let unsubscribe = null

  if (!enabled) return handle
  if (typeof ctx?.on !== 'function') {
    warn('[破甲] 宿主 ctx 没有 on()，无斜杠中文命令挂不上（斜杠命令 /pojia 不受影响）。')
    return handle
  }
  if (typeof run !== 'function') {
    warn('[破甲] 没给 run()，无斜杠中文命令挂不上（斜杠命令 /pojia 不受影响）。')
    return handle
  }

  const matcher = typeof match === 'function' ? match : null

  const onPreStep = async (payload, next) => {
    if (typeof next !== 'function') return undefined

    let hit = null
    try {
      hit = findChatCommand(payload?.messages, matcher)
    } catch (error) {
      stats.errors += 1
      stats.lastError = describeError(error)
      return next()
    }
    if (hit === null) return next()

    stats.commands += 1
    stats.lastInput = hit.rawInput
    stats.lastAt = new Date().toISOString()

    let result = null
    try {
      result = await run(hit.rawInput, { agent: payload?.agent })
    } catch (error) {
      stats.errors += 1
      stats.lastError = describeError(error)
      warn(`[破甲] 中文命令「破甲 ${hit.rawInput}」执行出错，这一句照常交给模型：${describeError(error)}`)
      return next()
    }

    const text = typeof result?.text === 'string' ? result.text.trim() : ''
    stats.lastAction = result?.kind ?? null
    if (text === '') {
      stats.fellBack += 1
      return next()
    }

    try {
      const events = appendChatReply(
        payload?.agent,
        { turn: payload?.turn, step: payload?.step },
        text,
        { messages: payload?.messages },
      )
      stats.appended = events
    } catch (error) {
      stats.fellBack += 1
      stats.lastError = describeError(error)
      warn(
        `[破甲] 中文命令的回执没能写进会话（${describeError(error)}），这一句照常交给模型 —— ` +
          '退化但不静默。斜杠命令 /pojia 可以直接用。',
      )
      return next()
    }

    stats.replies += 1
    handle.lastReply = text
    if (typeof onReply === 'function') {
      try {
        onReply({ input: hit.rawInput, text, action: result?.kind ?? null })
      } catch {
        /* 回调出错不影响回执 */
      }
    }
    return { kind: 'reject' }
  }

  try {
    unsubscribe = ctx.on('agent/pre-step', onPreStep)
  } catch (error) {
    stats.errors += 1
    stats.lastError = describeError(error)
    warn(`[破甲] 无斜杠中文命令挂载失败（斜杠命令 /pojia 不受影响）：${describeError(error)}`)
    return handle
  }

  log(`[破甲] 无斜杠中文命令已挂上：整条消息写「破甲」或「破甲 状态」就能用（不经过模型）。`)
  return handle
}

/** 一行状态（给 `/pojia status` 用）。 */
export function formatChatCommandStatus(handle) {
  if (handle === null || handle === undefined) return '（没接上这条通道的状态）'
  const s = handle.snapshot()
  const opts = handle.options ?? {}
  if (opts.enabled === false) return '关闭（config.chatCommand.enabled = false）'
  if (opts.hasRun !== true) return '挂不上：没有 run()'
  return (
    `已挂上（收到命令 ${s.commands} 条 · 回执成功 ${s.replies} 条 · ` +
    `退回模型 ${s.fellBack} 条 · 出错 ${s.errors} 次）`
  )
}
